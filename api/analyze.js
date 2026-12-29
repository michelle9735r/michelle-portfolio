// Vercel serverless function: first-pass website analysis using Google PageSpeed Insights.
// Optional environment variable: PAGESPEED_API_KEY (recommended for reliable quota).
const ALLOWED_CATEGORIES = ["performance", "seo", "accessibility", "best-practices"];

function json(res, status, body) {
  res.status(status).setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  return res.end(JSON.stringify(body));
}

function isPublicHostname(hostname) {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return false;
  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(host)) {
    const parts = host.split(".").map(Number);
    if (parts.some(n => n > 255)) return false;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
    if (a === 169 && b === 254) return false;
    if (a === 172 && b >= 16 && b <= 31) return false;
    if (a === 192 && b === 168) return false;
    return true;
  }
  if (host.includes(":")) return false; // Reject IP literals; public domain names are supported.
  return host.includes(".") && !host.startsWith(".") && !host.endsWith(".");
}

function scoreOf(categories, key) {
  const score = categories?.[key]?.score;
  return typeof score === "number" ? Math.round(score * 100) : null;
}

function buildSummary(scores, audits) {
  const values = Object.values(scores).filter(value => value !== null);
  if (!values.length) throw new Error("Google returned no usable Lighthouse scores.");
  scores.overall = Math.round(values.reduce((sum, value) => sum + value, 0) / values.length);

  let priority = "Review opportunities";
  if (scores.performance !== null && scores.performance < 60) priority = "Performance";
  else if (scores.seo !== null && scores.seo < 60) priority = "SEO";
  else if (scores.accessibility !== null && scores.accessibility < 70) priority = "Accessibility";
  else if (scores.bestPractices !== null && scores.bestPractices < 70) priority = "Best Practices";
  else if (scores.overall >= 90) priority = "Polish & growth";

  let lead = "No major first-pass opportunity was surfaced by the available Lighthouse data. A deeper review can still examine conversion flow, content and business fit.";
  const opportunities = Object.values(audits || {})
    .filter(audit => audit?.details?.type === "opportunity" && typeof audit.score === "number" && audit.score < 0.9 && audit.title)
    .sort((a, b) => a.score - b.score);
  if (opportunities[0]) {
    lead = `First technical signal: ${opportunities[0].title}. Combine this with the site's business context, conversion goals and audience.`;
  }
  return { priority, lead };
}


async function runBasicFallback(target) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  let page;
  try {
    page = await fetch(target.href, {
      redirect: "follow",
      headers: { "User-Agent": "MichellePortfolioWebsiteChecker/1.0", Accept: "text/html,application/xhtml+xml" },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timeout);
  }
  if (!page.ok) throw new Error("The website returned HTTP " + page.status + ".");
  const type = page.headers.get("content-type") || "";
  if (!type.includes("text/html") && !type.includes("application/xhtml+xml")) {
    throw new Error("The address did not return a readable HTML page.");
  }
  const html = (await page.text()).slice(0, 1500000);
  const title = /<title[^>]*>([\\s\\S]*?)<\\/title>/i.test(html);
  const description = /<meta[^>]+name=["']description["'][^>]+content=["'][^"']{20,}["']/i.test(html) ||
    /<meta[^>]+content=["'][^"']{20,}["'][^>]+name=["']description["']/i.test(html);
  const viewport = /<meta[^>]+name=["']viewport["']/i.test(html);
  const heading = /<h1(?:\\s|>)/i.test(html);
  const language = /<html[^>]+lang=["'][^"']+["']/i.test(html);
  const images = [...html.matchAll(/<img\\b[^>]*>/gi)].map(match => match[0]);
  const imagesWithAlt = images.filter(tag => /\\balt=["'][^"']*["']/i.test(tag)).length;
  const altScore = images.length ? Math.round(imagesWithAlt / images.length * 100) : 100;
  const seoChecks = [title, description, heading, language];
  const seo = Math.round(seoChecks.filter(Boolean).length / seoChecks.length * 100);
  const accessibility = Math.round(([heading, language, altScore >= 90].filter(Boolean).length / 3) * 100);
  const bestPractices = Math.round(([target.protocol === "https:", viewport, page.status < 400].filter(Boolean).length / 3) * 100);
  const available = [seo, accessibility, bestPractices];
  const overall = Math.round(available.reduce((sum, value) => sum + value, 0) / available.length);
  let priority = "Review opportunities";
  if (seo < 75) priority = "SEO fundamentals";
  else if (accessibility < 75) priority = "Accessibility";
  else if (bestPractices < 75) priority = "Best Practices";
  const missing = [];
  if (!title) missing.push("a page title");
  if (!description) missing.push("a meta description");
  if (!heading) missing.push("a primary H1 heading");
  if (!viewport) missing.push("a mobile viewport declaration");
  if (images.length && altScore < 90) missing.push("alt text on some images");
  const lead = missing.length
    ? "Fallback HTML check (not a Lighthouse speed test): review " + missing.join(", ") + ". Performance could not be measured while Google PageSpeed was unavailable."
    : "Fallback HTML check (not a Lighthouse speed test): the basic title, description, heading, language, mobile viewport and image-alt checks look present. Performance could not be measured while Google PageSpeed was unavailable.";
  return {
    success: true, mode: "basic", url: target.href,
    scores: { performance: null, seo, accessibility, bestPractices, overall },
    priority, lead
  };
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return json(res, 405, { success: false, error: "Use POST to analyze a website." });
  }

  try {
    const rawUrl = typeof req.body?.url === "string" ? req.body.url.trim() : "";
    if (!rawUrl || rawUrl.length > 2048) {
      return json(res, 400, { success: false, error: "Enter a valid public website URL." });
    }

    let target;
    try {
      target = new URL(rawUrl);
    } catch {
      return json(res, 400, { success: false, error: "The website URL is not valid. Include a domain such as example.com." });
    }

    if (!["http:", "https:"].includes(target.protocol) || !isPublicHostname(target.hostname) || target.username || target.password) {
      return json(res, 400, { success: false, error: "Please enter a public website address beginning with http:// or https://." });
    }

    const query = new URLSearchParams({ url: target.href, strategy: "mobile" });
    for (const category of ALLOWED_CATEGORIES) query.append("category", category);
    const apiKey = process.env.PAGESPEED_API_KEY || process.env.GOOGLE_PAGESPEED_API_KEY;
    if (apiKey) query.set("key", apiKey);

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 55000);
    let response;
    try {
      response = await fetch("https://www.googleapis.com/pagespeedonline/v5/runPagespeed?" + query.toString(), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: controller.signal
      });
    } finally {
      clearTimeout(timeout);
    }

    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const apiMessage = payload?.error?.message;
      const message = response.status === 429
        ? "Google PageSpeed is temporarily rate-limiting requests. Please try again shortly."
        : response.status === 400
          ? "Google PageSpeed could not analyze that page. Check the URL and try a public page."
          : "Google PageSpeed could not complete the analysis right now.";
      console.error("PageSpeed API error", response.status, apiMessage || "");
      if (response.status === 429) {
        try {
          const fallback = await runBasicFallback(target);
          return json(res, 200, fallback);
        } catch (fallbackError) {
          console.error("Basic HTML fallback failed:", fallbackError?.message || fallbackError);
          return json(res, 502, { success: false, error: "Google PageSpeed is rate-limiting requests, and the basic HTML check could not read this page. Please try again later or use another public URL." });
        }
      }
      return json(res, 502, { success: false, error: message });
    }

    const lighthouse = payload?.lighthouseResult;
    if (!lighthouse?.categories) {
      return json(res, 502, { success: false, error: "Google returned an incomplete Lighthouse report. Please try another public page." });
    }

    const categories = lighthouse.categories;
    const scores = {
      performance: scoreOf(categories, "performance"),
      seo: scoreOf(categories, "seo"),
      accessibility: scoreOf(categories, "accessibility"),
      bestPractices: scoreOf(categories, "best-practices")
    };
    const summary = buildSummary(scores, lighthouse.audits);

    return json(res, 200, {
      success: true,
      url: target.href,
      scores,
      priority: summary.priority,
      lead: summary.lead
    });
  } catch (error) {
    console.error("Website analysis failed:", error);
    const message = error?.name === "AbortError"
      ? "The analysis took too long. Please try again."
      : "The analysis service is temporarily unavailable. Please try again shortly.";
    return json(res, 502, { success: false, error: message });
  }
};
