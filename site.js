// Works out which "site" a URL belongs to, e.g. gist.github.com -> github.com,
// using the Public Suffix List so that different owners are never grouped.

let rules;
async function loadRules() {
  if (rules) return;
  const text = await (await fetch(chrome.runtime.getURL("public_suffixes.txt"))).text();
  rules = new Set(text.split("\n").filter((line) => line && !line.startsWith("//")));
}

const isIp = (host) => /^\d+(\.\d+){3}$/.test(host);

function suffixLength(labels) {
  for (let i = 0; i < labels.length; i++) {
    const name = labels.slice(i).join(".");
    if (rules.has("!" + name)) return labels.length - i - 1;
    if (rules.has(name)) return labels.length - i;
    if (i + 1 < labels.length && rules.has("*." + labels.slice(i + 1).join("."))) return labels.length - i;
  }
  return 1;
}

// Returns null for pages that cannot be handled, including bare public suffixes.
export async function siteOf(url) {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== "https:" && parsed?.protocol !== "http:") return null;

  const host = parsed.hostname.replace(/\.$/, "");
  if (host.startsWith("[")) return null; // Chrome finds no cookies for IPv6 addresses
  if (isIp(host) || !host.includes(".")) return host;

  await loadRules();
  const labels = host.split(".");
  const length = suffixLength(labels);
  return labels.length > length ? labels.slice(-length - 1).join(".") : null;
}

// The addresses under a site that have other owners, apart from those that the
// list only has a pattern for.
export async function othersUnder(site) {
  await loadRules();
  return [...rules].filter((rule) => rule.endsWith("." + site) && !rule.startsWith("*")).map((rule) => rule.replace("!", ""));
}
