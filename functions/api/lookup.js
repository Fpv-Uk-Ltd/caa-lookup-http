// functions/api/lookup.js - CAA Operator/Flyer ID lookup via direct HTTP requests
// (no headless browser - Cloudflare Pages Functions run on Workers, which has no Chrome)
//
// The CAA check-a-registration flow is a plain server-rendered ASP.NET Core
// wizard (session cookie + per-page __RequestVerificationToken CSRF token).
// We replay it as a chain of fetches instead of driving a real browser.

const BASE = "https://register-drones.caa.co.uk/check-a-registration";

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

class CookieJar {
  constructor() {
    this.cookies = new Map();
  }

  update(response) {
    const setCookies =
      typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie()
        : response.headers.get("set-cookie")
        ? [response.headers.get("set-cookie")]
        : [];

    for (const cookieStr of setCookies) {
      const pair = cookieStr.split(";")[0];
      const eq = pair.indexOf("=");
      if (eq > -1) {
        this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
      }
    }
  }

  header() {
    return Array.from(this.cookies.entries())
      .map(([name, value]) => `${name}=${value}`)
      .join("; ");
  }
}

// Performs one logical step of the wizard: sends the request, then follows
// any 3xx redirect chain (as plain GETs) until it lands on a 200 page,
// merging cookies from every hop along the way.
async function fetchFollow(jar, url, init = {}) {
  let currentUrl = url;
  let currentInit = init;

  for (let hop = 0; hop < 5; hop++) {
    const headers = new Headers(currentInit.headers || {});
    headers.set("User-Agent", USER_AGENT);
    const cookieHeader = jar.header();
    if (cookieHeader) headers.set("Cookie", cookieHeader);

    const response = await fetch(currentUrl, {
      ...currentInit,
      headers,
      redirect: "manual",
    });
    jar.update(response);

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`Redirect (${response.status}) with no Location header`);
      }
      currentUrl = new URL(location, currentUrl).toString();
      currentInit = {}; // subsequent hop is a plain GET
      continue;
    }

    return response;
  }

  throw new Error("Too many redirects while talking to the CAA register");
}

function extractToken(html) {
  const match = html.match(
    /name="__RequestVerificationToken"[^>]*value="([^"]+)"/
  );
  if (!match) {
    throw new Error(
      "Could not find CSRF token on page - the CAA site may have changed or returned an error page"
    );
  }
  return match[1];
}

// Reads the text content of a simple leaf element by id, e.g. <span id="x">Text</span>.
function textById(html, id) {
  const match = html.match(new RegExp(`id=["']${id}["'][^>]*>([^<]*)<`));
  return match ? match[1].trim() : null;
}

function hasId(html, id) {
  return html.includes(`id="${id}"`) || html.includes(`id='${id}'`);
}

function parseResult(html) {
  const notFound = /No registration found/i.test(html);
  const isOrg = hasId(html, "digital-validation-org-name");
  const isExpired = hasId(html, "registration-status-operator-expired");
  const orgName = textById(html, "digital-validation-org-name") || "";
  const expiryText = textById(html, "digital-validation-expiry-date") || "Unknown";

  let statusLabel;
  let statusText;

  if (notFound) {
    statusLabel = "Not_Found";
    statusText = "No registration found";
  } else if (isOrg && isExpired) {
    statusLabel = "Organisation_Expired";
    statusText = "Organisation, Expired";
  } else if (isOrg) {
    statusLabel = "Organisation";
    statusText = "Organisation";
  } else if (isExpired) {
    statusLabel = "Expired";
    statusText = "Expired";
  } else {
    statusLabel = "Valid";
    statusText = "Valid";
  }

  return { isOrg, orgName, expiryText, statusLabel, statusText };
}

async function lookupOperator(operatorId, firstName, lastName) {
  const jar = new CookieJar();
  const formHeaders = { "Content-Type": "application/x-www-form-urlencoded" };

  // Step 1: landing page -> click "Start now"
  let response = await fetchFollow(jar, BASE);
  let html = await response.text();
  let token = extractToken(html);

  response = await fetchFollow(jar, BASE, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({ __RequestVerificationToken: token }),
  });
  html = await response.text();
  token = extractToken(html);

  // Step 2: enter registration (operator/flyer) ID
  response = await fetchFollow(jar, `${BASE}/enter-registration-number`, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      __RequestVerificationToken: token,
      RegistrationNumber: operatorId,
    }),
  });
  html = await response.text();
  token = extractToken(html);

  // Step 3: enter name -> lands on the result page
  response = await fetchFollow(jar, `${BASE}/enter-name`, {
    method: "POST",
    headers: formHeaders,
    body: new URLSearchParams({
      __RequestVerificationToken: token,
      GivenName: firstName,
      FamilyName: lastName,
    }),
  });
  html = await response.text();

  const parsed = parseResult(html);

  return {
    firstName,
    lastName,
    operatorId,
    status: parsed.statusText,
    statusLabel: parsed.statusLabel,
    isOrganisation: parsed.isOrg,
    organisationName: parsed.isOrg ? parsed.orgName : null,
    expiryDate: parsed.expiryText,
  };
}

export async function onRequestGet(context) {
  const url = new URL(context.request.url);
  const id = url.searchParams.get("id");
  const fname = url.searchParams.get("fname");
  const lname = url.searchParams.get("lname");

  if (!id || !fname || !lname) {
    return Response.json(
      {
        error: "Missing required parameters",
        message: "Please provide id, fname, and lname query parameters",
      },
      { status: 400 }
    );
  }

  try {
    const result = await lookupOperator(id, fname, lname);
    return Response.json(result);
  } catch (error) {
    return Response.json(
      { error: "Lookup failed", message: error.message },
      { status: 500 }
    );
  }
}
