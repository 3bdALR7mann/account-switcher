// Reads and replaces the live login session (cookies + localStorage) of a site.
import { siteOf } from "./site.js";
import { runIn, sleep } from "./pages.js";
import { markAsUsed } from "./vault.js";

// Time for the last writes of a page that has just been left to arrive.
const SETTLE = 200;
// Longest time for a change of localStorage to reach every page of its origin.
const SPREAD = 3000;
const READ_TIMEOUT = 10000;
const ATTEMPTS = 3;

// For the sites where they are known: the cookie that says who is signed in,
// and the one that holds the login. The first can outlive the second.
const KNOWN_COOKIES = {
  "github.com": ["dotcom_user", "user_session"],
  "x.com": ["twid", "auth_token"],
  "twitter.com": ["twid", "auth_token"],
  "facebook.com": ["c_user", "xs"],
  "messenger.com": ["c_user", "xs"],
  "instagram.com": ["ds_user_id", "sessionid"],
};

const cookieUrl = (c) => `${c.secure ? "https" : "http"}://${c.domain.replace(/^\./, "")}${c.path}`;
export const cookieId = (c) => JSON.stringify([c.name, c.domain, c.path, c.partitionKey ?? null]);
export const isAlive = (c) => c.session || c.expirationDate > Date.now() / 1000;
const cookieValue = (cookies, name) => cookies.find((c) => c.name === name)?.value;

// Sites can store a cookie under a path that no URL can have, like one with a
// space. Chrome never sends it back, and an extension cannot remove it.
const isUsable = (c) => URL.parse(cookieUrl(c))?.pathname === c.path;

// Some subdomains belong to other owners, like the buckets under s3.amazonaws.com,
// and some cookies were stored while the site was embedded in another one. Neither
// is part of this session.
export async function belongsTo(site, c) {
  const top = c.partitionKey?.topLevelSite;
  return isUsable(c) && (await siteOf(cookieUrl(c))) === site && (!top || (await siteOf(top)) === site);
}

// Chrome shows the ones that are not Secure only to an extension with access to http pages too.
export async function siteCookies(site) {
  const all = await chrome.cookies.getAll({ domain: site, partitionKey: {} });
  const ours = await Promise.all(all.map((c) => belongsTo(site, c)));
  return all.filter((_, i) => ours[i]);
}

// These run in the site's pages, and first check where they are: see runIn().
// Storage travels as JSON text, which keeps strings that are not valid Unicode.
// It is sorted, so two texts are equal when they hold the same entries.
function readStorage(origin) {
  if (self.origin !== origin) return null;
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)).sort();
  return JSON.stringify(keys.map((k) => [k, localStorage.getItem(k)]));
}

const pack = (entries = []) => JSON.stringify([...entries].sort(([a], [b]) => (a < b ? -1 : 1)));

// Touches only the entries that differ. That way another page of the origin shows
// the wanted content only when every change has reached it, and nothing arrives
// after that. It gives up when it runs late, because something else may be wanted by then.
function writeStorage(origin, packed, lastMoment) {
  if (self.origin !== origin || Date.now() > lastMoment) return;
  const wanted = new Map(JSON.parse(packed));
  const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i));
  // Removing comes first, to stay within the quota.
  for (const k of keys) if (localStorage.getItem(k) !== wanted.get(k)) localStorage.removeItem(k);
  for (const [k, v] of wanted) if (localStorage.getItem(k) === null) localStorage.setItem(k, v);
}

function clearTab(origin) {
  if (self.origin !== origin) return false;
  globalThis.kept ??= Object.entries(sessionStorage);
  sessionStorage.clear();
  return true;
}

function refillTab(origin) {
  if (self.origin === origin) for (const [k, v] of globalThis.kept ?? []) sessionStorage.setItem(k, v);
}

const inEach = (pages, func, ...args) => Promise.all(pages.map((page) => runIn(page, func, page.origin, ...args)));

// Changes from one page take time to reach the others, so the pages of an origin must
// agree. The login must have been the same for a moment, because a late answer can
// replace it until it is put back: see late.js.
export async function capture(site, getPages) {
  const end = Date.now() + READ_TIMEOUT;
  while (Date.now() < end) {
    const earlier = loginIn(await siteCookies(site));
    await sleep(SETTLE);
    const pages = await getPages();
    const views = await inEach(pages, readStorage);
    const read = pages.map(({ origin }, i) => [origin, views[i]]).filter(([, view]) => view !== null);
    const storage = new Map(read);
    const isComplete = pages.every(({ origin }) => storage.has(origin)); // a page can be replaced just before it is read
    const isSettled = read.every(([origin, view]) => storage.get(origin) === view);
    const cookies = await siteCookies(site);
    const isSteady = loginIn(cookies) === earlier;
    if (isComplete && isSettled && isSteady) {
      return { cookies, storage: Object.fromEntries([...storage].map(([origin, view]) => [origin, JSON.parse(view)])) };
    }
  }
  throw new Error("NOT_READ");
}

export const isEmpty = (snap) =>
  snap.cookies.length === 0 && Object.values(snap.storage).every((entries) => entries.length === 0);

export const isKnown = (site) => site in KNOWN_COOKIES;

// Who signed in last, for the sites where that can be known.
const lastUser = (site, cookies) => cookieValue(cookies, KNOWN_COOKIES[site]?.[0]);

export const isSignedOut = (site, cookies) => isKnown(site) && !cookieValue(cookies, KNOWN_COOKIES[site][1]);

// Who is signed in now.
export const identityOf = (site, cookies) => (isSignedOut(site, cookies) ? undefined : lastUser(site, cookies));

function isSomeoneElse(site, savedCookies, liveCookies) {
  const [saved, live] = [savedCookies, liveCookies].map((cookies) => lastUser(site, cookies));
  return Boolean(saved && live && saved !== live);
}

// Cookies of the services in front of a site, like Cloudflare. They come and go by themselves.
const NOT_OF_THE_SITE = /^(__cf|_cfuvid$|cf_clearance$|ARRAffinity|BIGipServer|TS01|NSC_|ak_bmsc$|bm_(mi|s|so|ss|lso|sv|sz)$|incap_ses_|visid_incap_|nlbi_)/;

// HttpOnly cookies are the ones that normally carry the login.
const loginCookies = (cookies) => cookies.filter((c) => c.httpOnly && isAlive(c) && !NOT_OF_THE_SITE.test(c.name));

// The ones that are different for every sign-in. A shorter value can be a setting.
const uniqueLogins = (site, cookies) =>
  isKnown(site) ? cookies.filter((c) => c.name === KNOWN_COOKIES[site][1]) : loginCookies(cookies).filter((c) => c.value.length >= 16);

const loginIn = (cookies) => JSON.stringify(cookies.filter((c) => c.httpOnly).map((c) => [cookieId(c), c.value]).sort());

const valuesOf = (cookies) => new Map(cookies.map((c) => [cookieId(c), c.value]));

// True when there is a login that is not in the saved cookies. The site can have
// renewed it, or the user can have signed in again.
export function hasNewLogin(site, savedCookies, liveCookies) {
  const saved = valuesOf(savedCookies);
  return uniqueLogins(site, liveCookies).some((c) => saved.get(cookieId(c)) !== c.value);
}

// False when the user signed out on the website or, where that can be known, signed in as someone else.
export function looksLikeSameLogin(site, savedCookies, liveCookies) {
  const user = identityOf(site, savedCookies);
  if (user) return identityOf(site, liveCookies) === user;
  if (isSomeoneElse(site, savedCookies, liveCookies)) return false;
  if (hasNewLogin(site, savedCookies, liveCookies)) return true;

  // Nothing is new, so what is gone or empty now was taken away, and any of them can be the login.
  const live = valuesOf(liveCookies);
  const unique = uniqueLogins(site, savedCookies);
  if (unique.length) return unique.every((c) => live.get(cookieId(c)) === c.value);
  return loginCookies(savedCookies).every((c) => live.get(cookieId(c)));
}

// Databases that hold a login: of Firebase, which many sites use to sign in, and of WhatsApp.
const LOGIN_DATABASES = ["firebaseLocalStorageDb", "signal-storage"];

// What a page keeps in places that are not copied.
async function otherStores(loginDatabases) {
  const names = (await indexedDB.databases()).map(({ name }) => name);
  if (names.some((name) => loginDatabases.includes(name))) return "login";
  return sessionStorage.length || names.length ? "something" : "nothing";
}

// Whether the login lives in a place that is not copied.
export async function isElsewhere(live, getPages) {
  const found = await Promise.all((await getPages()).map((page) => runIn(page, otherStores, LOGIN_DATABASES)));
  return found.includes("login") || (isEmpty(live) && found.includes("something"));
}

export const removeCookie = (c) =>
  chrome.cookies.remove({ url: cookieUrl(c), name: c.name, ...(c.partitionKey && { partitionKey: c.partitionKey }) });

// From http, Chrome refuses a plain cookie next to a Secure one with the same name.
export function setCookie(c) {
  const { name, value, path, secure, httpOnly, sameSite, partitionKey } = c;
  return chrome.cookies
    .set({
      url: cookieUrl({ ...c, secure: true }),
      name,
      value,
      path,
      secure,
      httpOnly,
      sameSite,
      ...(!c.hostOnly && { domain: c.domain }),
      ...(!c.session && { expirationDate: c.expirationDate }),
      ...(partitionKey && { partitionKey }),
    })
    .catch(() => {}); // see apply()
}

// Every page has its own view of the storage. Waits until all of them show what is wanted.
async function allShow(pages, wanted) {
  for (const end = Date.now() + SPREAD; ; await sleep(50)) {
    const views = await inEach(pages, readStorage);
    if (views.every((view, i) => view === wanted.get(pages[i].origin))) return true;
    if (Date.now() > end || views.includes(null)) return false;
  }
}

// Replaces the live session through the pages of a paused site, in the given
// origins only, because what has not been read must not be lost. The site is never
// told to sign out, so the previous session stays valid on the server. Returns
// which origins were replaced.
export async function apply(site, snap, origins, getPages, { undoing = false } = {}) {
  const wanted = new Map(snap.cookies.filter((c) => isUsable(c) && isAlive(c)).map((c) => [cookieId(c), c]));
  const cookies = [...wanted.values()];
  const packed = new Map(origins.map((origin) => [origin, pack(snap.storage[origin])]));

  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const pages = (await getPages()).filter(({ origin }) => packed.has(origin));
    await Promise.all((await siteCookies(site)).map(removeCookie));
    await Promise.all(cookies.map(setCookie));
    // One page writes for its whole origin, because the changes of several pages would get mixed up.
    const writers = [...new Map(pages.map((page) => [page.origin, page])).values()];
    const lastMoment = Date.now() + SPREAD / 2;
    await Promise.all(writers.map((page) => runIn(page, writeStorage, page.origin, packed.get(page.origin), lastMoment)));

    // Check the result, in case something of the old session arrived late.
    await sleep(SETTLE);
    if (!(await allShow(pages, packed))) continue;
    const live = await siteCookies(site);
    const isClean = live.every((c) => wanted.get(cookieId(c))?.value === c.value);
    // The browser can refuse a cookie. That is no reason to give up, unless no login is left.
    const hasLogin = !uniqueLogins(site, cookies).length || uniqueLogins(site, live).length > 0;
    if (!isClean || (live.length < wanted.size && (attempt < ATTEMPTS || !hasLogin))) continue;

    // What a tab keeps for itself goes last, so most switches that fail leave it alone.
    const results = await inEach(pages, undoing ? refillTab : clearTab);
    if (undoing || results.every(Boolean)) return new Set(pages.map(({ origin }) => origin));
  }
  throw new Error("INCOMPLETE");
}

// Not possible before the site is open again.
export async function markCookiesAsUsed(site) {
  const urls = (await siteCookies(site)).map((c) => cookieUrl({ ...c, secure: true }));
  await Promise.all([...new Set(urls)].map(markAsUsed));
}

// The name of the account that is signed in, for the site where a cookie tells it.
export const nameOf = (site, cookies) => (site === "github.com" ? identityOf(site, cookies) : undefined);
