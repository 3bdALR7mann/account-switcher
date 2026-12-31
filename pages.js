// Finds the site's open pages, and pauses the site while its session is replaced.
import { othersUnder, siteOf } from "./site.js";

const SCRIPT_TIMEOUT = 3000;
const OPEN_TIMEOUT = 20000;
const RETRY_TIMEOUT = 2000; // for an address that did not open the last time either
const RULE_IDS = [1, 2];

// Small and static on most sites, so it loads fast.
const QUIET_PATH = "/robots.txt";

// Loading one of these again could repeat a sign-in or a sign-out.
const AUTH_URL =
  /(log|sign)(out|off)|(?<![a-z])(log|sign)[-_](out|off)(?![a-z])|end[-_]?session|sessions?\/(end|destroy)|\/slo\b|[?&#](code|ticket|id_token|access_token|SAMLResponse)=|^[^?#]*\/(log|sign)[-_]?(in|on)\/?([?#]|$)/i;

const BUSY = { busy: true };

// The tabs that withPages() opens itself, and those of a worker that was stopped midway.
const helperTabs = new Set();
const leftBehind = chrome.storage.session.get("undo").then(({ undo }) => undo?.helpers ?? []);
export const isHelperTab = async (id) => helperTabs.has(id) || (await leftBehind).includes(id);

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const quietUrl = (url) => new URL(url).origin + QUIET_PATH;
const withoutHash = (url) => url.split("#")[0];

function safeUrl(url) {
  const { origin, href } = new URL(url);
  return AUTH_URL.test(href.slice(origin.length)) ? `${origin}/` : href;
}

// Resolves to an empty list when the page cannot be scripted, and to BUSY when it
// does not answer (frozen, stuck, or showing a dialog).
function inject(target, func, args = []) {
  const run = chrome.scripting.executeScript({ target, func, args, injectImmediately: true }).catch(() => []);
  return Promise.race([run, sleep(SCRIPT_TIMEOUT).then(() => BUSY)]);
}

// Runs a function in this page. When the page has just been left, Chrome can run
// it in the next one instead, so anything that changes data must check where it is.
export async function runIn({ tabId, documentId }, func, ...args) {
  return (await inject({ tabId, documentIds: [documentId] }, func, args))[0]?.result ?? null;
}

const describe = () => ({
  origin: self.origin, // "null" in a sandboxed page, which has no storage
  quiet: document.contentType === "text/plain", // such a page runs no code
  hasCode: document.scripts.length > 0,
  objected: Boolean(globalThis.objected),
  scroll: [scrollX, scrollY],
});

async function pageIn(tabId) {
  const found = await inject({ tabId }, describe);
  if (found === BUSY) return BUSY;
  return found[0]?.result ? { tabId, documentId: found[0].documentId, ...found[0].result } : null;
}

const ownOrigin = () => self.origin;
const originsOfParts = () => performance.getEntriesByType("resource").map(({ name }) => URL.parse(name)?.origin ?? "");

// What one of these finds in this tab, as far as it belongs to the site. The
// frames of a page can be pages of another origin, with a storage of their own.
async function originsIn(site, tabId, func) {
  const frames = await inject({ tabId, allFrames: true }, func);
  if (frames === BUSY) return [];
  const found = [...new Set(frames.flatMap(({ result }) => result ?? []))];
  const sites = await Promise.all(found.map(siteOf));
  return found.filter((_, i) => sites[i] === site);
}

// Every tab that shows the site or is on its way to it. `at` is the address on
// the site, `url` is where the tab is going, or where it is.
async function siteTabs(site) {
  const tabs = await chrome.tabs.query({});
  const found = await Promise.all(
    tabs.map(async ({ id, status, url = "", pendingUrl }) => {
      const at = (await siteOf(url)) === site ? url : pendingUrl ?? "";
      return (await siteOf(at)) === site && { id, status, at, url: pendingUrl ?? url, moving: Boolean(pendingUrl) };
    }),
  );
  return found.filter(Boolean);
}

// True when a page of the site has opened a window and filled it with code. It has
// no address to come back to, so it cannot be paused like the others.
async function hasLooseWindow(site) {
  const hidden = (await chrome.tabs.query({})).filter(({ url }) => !url);
  const pages = await Promise.all(hidden.map(({ id }) => pageIn(id)));
  const sites = await Promise.all(pages.map((page) => (page?.hasCode ? siteOf(page.origin) : null)));
  return sites.includes(site);
}

// While these rules are on, the site's pages arrive as plain text. Later on,
// `closed` also keeps everything else from contacting the site. Until then its
// open pages still run, and some sign out when a request fails, so only the
// messages that pages send while they are being left are blocked.
async function setRules(site, { closed = false } = {}) {
  const domains = { requestDomains: [site], excludedRequestDomains: await othersUnder(site) };
  const types = closed ? { excludedResourceTypes: ["main_frame"] } : { resourceTypes: ["ping"] };
  const asText = {
    id: RULE_IDS[0],
    condition: { ...domains, resourceTypes: ["main_frame"] },
    action: {
      type: "modifyHeaders",
      responseHeaders: [
        { header: "content-type", operation: "set", value: "text/plain" },
        { header: "x-content-type-options", operation: "set", value: "nosniff" },
        // These could turn the page into a download, lead away from the origin, or cut it off from its storage.
        ...["content-disposition", "location", "refresh", "content-security-policy"].map((header) => ({ header, operation: "remove" })),
      ],
    },
  };
  const block = { id: RULE_IDS[1], condition: { ...domains, ...types }, action: { type: "block" } };
  return chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: RULE_IDS, addRules: [asText, block] });
}

// Waits for the tab to show another page. When it comes to rest without one,
// resolves to what it still shows.
async function nextPage(tabId, documentId, deadline) {
  for (let rest = 0; ; ) {
    if (Date.now() > deadline) throw new Error("TAB_BUSY");
    await sleep(50);
    const page = await pageIn(tabId);
    if (page?.documentId && page.documentId !== documentId) return page;
    const { status } = await chrome.tabs.get(tabId);
    rest = page !== BUSY && status !== "loading" ? rest + 1 : 0;
    // An error page cannot be scripted, and nothing more will come.
    if (rest === (page ? 20 : 4)) return page;
  }
}

function watchForObjection() {
  globalThis.objected = false;
  addEventListener("beforeunload", (event) => (globalThis.objected ||= event.defaultPrevented || Boolean(event.returnValue)));
}

// Takes a tab to a page of its origin that runs no code. Otherwise a page could
// write the old account's data back, or notice that its data is gone and sign
// out on the server. Resolves to null when the tab shows no page of the site.
async function quieten(site, { id, at, moving, isNew, isHelper }, page, timeout) {
  // What the tab was already on its way to before the pause would still come with code.
  if (page?.quiet && !(isNew && moving)) return page;
  const deadline = Date.now() + timeout;
  const goTo = (url) => chrome.tabs.update(id, { url });
  // Also gets past a service worker, or a script that handles the site's links itself.
  const reload = async () => {
    const { url } = await chrome.tabs.get(id);
    if (!url) return goTo(quietUrl(at)); // the tab has not left its empty page
    return safeUrl(url) === url ? chrome.tabs.reload(id, { bypassCache: true }) : goTo(safeUrl(url));
  };

  if (page?.documentId) await runIn(page, watchForObjection);
  const steps = [
    // Replacing keeps the quiet page out of the tab's history. Chrome ignores it when the tab is already on its way.
    () => (page?.documentId && !moving ? runIn(page, (to) => location.replace(to), quietUrl(at)) : goTo(quietUrl(at))),
    reload,
    () => goTo(withoutHash(safeUrl(at))),
    reload,
  ];
  // A sleeping tab shows no page. Loading its own one adds nothing to its history.
  if (!page && !moving && !isHelper) steps.unshift(reload);
  try {
    for (const step of steps) {
      const before = page?.documentId;
      await step();
      page = await nextPage(id, before, deadline);
      if (page?.quiet) return page;
      if (!isHelper && (await siteOf((await chrome.tabs.get(id)).url ?? "")) !== site) return null;
      if (page?.objected) break; // the user chose to stay on a page with unsaved changes
    }
  } catch (error) {
    if (await chrome.tabs.get(id).catch(() => null)) throw error;
    return null; // closed meanwhile
  }
  if (page) throw new Error("TAB_BUSY");
  return null;
}

// A reload goes back to the scroll position that the page had when it was left.
function goBack(url, [x, y]) {
  document.documentElement.style.cssText = `width: ${x + innerWidth}px; height: ${y + innerHeight}px`;
  scrollTo(x, y);
  history.replaceState(null, "", url);
  location.reload();
}

// Takes a tab back to where it was, or to where the user sent it meanwhile.
// `was` is missing for tabs that were opened during the pause.
async function resume({ id, status, url, moving }, was) {
  const page = await pageIn(id);
  if (page === BUSY) return BUSY;
  if (page && !page.quiet && page.documentId === was?.documentId) {
    if (status === "loading") await runIn(page, () => stop());
    return; // the user chose to stay
  }
  const sent = was && [quietUrl(was.at), withoutHash(safeUrl(was.at))].includes(url);
  const { href, origin } = Object.assign(new URL(sent ? was.url : url), { username: "", password: "" });
  const safe = safeUrl(href);
  // A page that is still loading was asked for during the pause, so it would arrive as text.
  if (!page || moving || page.origin !== origin) return chrome.tabs.update(id, { url: safe });
  if (safe === href) return runIn(page, goBack, href, sent && was.scroll ? was.scroll : [0, 0]);
  if (!page.quiet) return;
  // Leaves the address one step back in the tab's history.
  await runIn(page, (to) => history.replaceState(null, "", to), href);
  return chrome.tabs.update(id, { url: safe });
}

// Puts everything back. What to undo is stored outside the worker's memory, so
// this also cleans up after a worker that was stopped midway.
export async function cleanUp() {
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: RULE_IDS });
  const { undo, late = [] } = await chrome.storage.session.get(["undo", "late"]);

  // A tab that did not answer before can still leave for the quiet page when the user answers its dialog.
  const waiting = new Map();
  for (const was of late) {
    const tab = (await siteTabs(was.site)).find(({ id }) => id === was.id);
    if (tab && (await pageIn(tab.id)) === BUSY) waiting.set(tab.id, was);
    else if (tab?.url === quietUrl(was.at)) await resume(tab, was).catch(() => {});
  }
  if (undo) {
    await Promise.all(undo.helpers.map((id) => chrome.tabs.remove(id).catch(() => {})));
    helperTabs.clear();
    const tabs = await siteTabs(undo.site);
    await Promise.all(
      tabs.map(async (tab) => {
        const was = undo.tabs.find(({ id }) => id === tab.id);
        const state = await resume(tab, was).catch(() => {});
        if (state === BUSY && was && !waiting.has(tab.id)) waiting.set(tab.id, { ...was, site: undo.site });
      }),
    );
  }
  await chrome.storage.session.remove("undo");
  await chrome.storage.session.set({ late: [...waiting.values()] });
  if (!waiting.size) await chrome.alarms.clear("clean-up");
}

// Calls `work` with a function that returns the pages to work with: one for
// every open tab and at least one for every known origin, because localStorage
// can only be reached from a page of the same origin. It has to be called before
// every step, since the user can reload or close a tab at any time. `work` also
// gets three sets: all origins, including those that could not be opened, the ones
// that had a page, and the ones that these pages have loaded something from. An
// origin in `doubtful` could not be opened the last time, so it gets less time.
// None of the site's code runs until `work` is done.
export async function withPages(site, { known, doubtful }, work) {
  await cleanUp();
  if (await hasLooseWindow(site)) throw new Error("WINDOW_OPEN");
  const undo = { site, tabs: [], helpers: [] };
  const saveUndo = () => chrome.storage.session.set({ undo });
  const origins = new Set(known);
  const used = new Set();
  const loadedFrom = new Set();
  const open = new Set(); // origins that had an open page, so they must stay reachable
  const unreachable = new Set();

  async function openHelpers(wanted) {
    if (!wanted.length) return;
    const tabs = await Promise.all(wanted.map(() => chrome.tabs.create({ url: "about:blank", active: false })));
    for (const { id } of tabs) {
      undo.helpers.push(id);
      helperTabs.add(id);
    }
    await saveUndo();
    await Promise.all(
      tabs.map(async ({ id }, i) => {
        const timeout = doubtful.includes(wanted[i]) ? RETRY_TIMEOUT : OPEN_TIMEOUT;
        const page = await quieten(site, { id, at: `${wanted[i]}/`, isHelper: true }, null, timeout).catch(() => null);
        if (page?.origin !== wanted[i]) unreachable.add(wanted[i]);
      }),
    );
  }

  async function getPages() {
    const tabs = (await siteTabs(site)).filter(({ id }) => !undo.helpers.includes(id));
    const isNew = ({ id }) => !undo.tabs.some((tab) => tab.id === id);
    const inNewTabs = (func) => Promise.all(tabs.filter(isNew).map(({ id }) => originsIn(site, id, func)));
    const [ofPages, ofParts] = await Promise.all([ownOrigin, originsOfParts].map(inNewTabs));
    for (const origin of ofPages.flat()) used.add(origin);
    for (const origin of ofParts.flat()) loadedFrom.add(origin);
    for (const origin of [...used, ...tabs.map(({ at }) => new URL(at).origin)]) origins.add(origin);
    const shown = await Promise.all(tabs.map(({ id }) => pageIn(id)));
    tabs.forEach((tab, i) => {
      const { id, at, url } = tab;
      tab.isNew = isNew(tab);
      if (shown[i]?.documentId && shown[i].origin !== "null") open.add(shown[i].origin);
      if (tab.isNew) undo.tabs.push({ id, at, url, documentId: shown[i]?.documentId, scroll: shown[i]?.scroll });
    });
    await saveUndo();
    const results = await Promise.allSettled(tabs.map((tab, i) => quieten(site, tab, shown[i], OPEN_TIMEOUT)));
    const failed = results.find(({ status }) => status === "rejected");
    if (failed) throw failed.reason;
    const pages = results.map(({ value }) => value);
    const usable = async () => [...pages, ...(await Promise.all(undo.helpers.map(pageIn)))].filter((page) => origins.has(page?.origin));
    const missing = async () => [...origins.difference(new Set((await usable()).map(({ origin }) => origin)))];

    await openHelpers((await missing()).filter((origin) => !unreachable.has(origin)));
    if ((await missing()).some((origin) => open.has(origin))) throw new Error("UNREACHABLE");
    return usable();
  }

  try {
    // Starts the worker again if it is stopped before it can clean up.
    await chrome.alarms.create("clean-up", { delayInMinutes: 2, periodInMinutes: 1 });
    await setRules(site);
    await getPages();
    await setRules(site, { closed: true });
    return await work(getPages, origins, used, loadedFrom);
  } finally {
    await cleanUp();
  }
}
