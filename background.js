import * as late from "./late.js";
import * as session from "./session.js";
import * as vault from "./vault.js";
import { cleanUp, isHelperTab, withPages } from "./pages.js";
import { siteOf } from "./site.js";
import version from "./version.js";

const EMPTY = { cookies: [], storage: {} };

// active: the account that was opened last, or null while that is unknown.
// interrupted: a switch was cut short, so the live session may be a mix.
// origins: addresses of the site that had a page since the last switch began.
// stale: addresses that the last switch did not replace, each with the account
//   whose data it still holds, or null when that is unknown.
// accounts: `snap` is the copy of the account's session. It is made when another
//   account is opened. Until then it is empty, or has the cookies from when the
//   account got its name. With `auto`, the user has not chosen the name.
const siteIn = (sites, site) =>
  (sites[site] = { active: null, interrupted: false, origins: [], stale: {}, accounts: [], ...sites[site] });

function accountIn(entry, id) {
  const account = entry.accounts.find((a) => a.id === id);
  if (!account) throw new Error("NOT_FOUND");
  return account;
}

function newAccount({ accounts }) {
  let number = accounts.length + 1;
  while (accounts.some((a) => a.name === `حساب ${number}`)) number++;
  return { id: crypto.randomUUID(), name: `حساب ${number}`, auto: true, snap: EMPTY };
}

const hasCopy = ({ snap }) => Object.keys(snap.storage).length > 0;

// Nobody signed in to it, and the user did not give it a name either. Its only
// login can still be at an address that did not open.
const isUnused = ({ stale }, { id, auto, snap }) => Boolean(auto) && session.isEmpty(snap) && !Object.values(stale).includes(id);

const nameNow = (site, { name, auto }, cookies) => (auto && session.nameOf(site, cookies)) || name;

// The account that is signed in now, because the user can also sign in and out on the website itself.
function findLive(site, { accounts, active, interrupted }, cookies) {
  if (interrupted) return undefined;
  const user = session.identityOf(site, cookies);
  const ofUser = accounts.filter((a) => user && session.identityOf(site, a.snap.cookies) === user);
  const isSame = (a) => a.id === active && session.looksLikeSameLogin(site, a.snap.cookies, cookies);
  return ofUser.find((a) => a.id === active) ?? ofUser[0] ?? accounts.find(isSame);
}

// Whether somebody is signed in who has no account in the list. Where nothing
// tells who it is, that is only certain when no account can be the one.
function isSomeoneNew(site, { accounts, active, interrupted }, cookies) {
  if (interrupted && accounts.length) return false;
  if (!session.isKnown(site)) return !accounts.length || (!active && session.hasNewLogin(site, [], cookies));
  const user = session.identityOf(site, cookies);
  return Boolean(user) && !accounts.some((a) => session.identityOf(site, a.snap.cookies) === user);
}

// Whether nobody is signed in. When accounts were saved without the cookies that
// the site is known for, it has changed them, and their absence means nothing.
function isNobody(site, { accounts }, live) {
  const saved = accounts.filter((a) => !session.isEmpty(a.snap));
  const isReliable = !saved.length || saved.some((a) => session.identityOf(site, a.snap.cookies));
  return session.isEmpty(live) || (isReliable && session.isSignedOut(site, live.cookies));
}

// Origins that could not be read keep what was saved for them.
const update = (account, live) => (account.snap = { ...live, storage: { ...account.snap.storage, ...live.storage } });

// Whose data an address holds while `id` is signed in, or null when nobody knows.
// What an earlier account left behind stays its own until the address has a page,
// because the user can sign in there. Then it is not kept for anyone.
function ownerOf({ stale, origins }, origin, id) {
  if (!(origin in stale) || stale[origin] === id) return id;
  return origins.includes(origin) ? null : stale[origin];
}

// Gives earlier accounts what they left behind, and returns the rest of the live session.
function takeOwn(entry, live, id) {
  const storage = {};
  for (const [origin, entries] of Object.entries(live.storage)) {
    const owner = ownerOf(entry, origin, id);
    const account = entry.accounts.find((a) => a.id === owner);
    if (owner === id) storage[origin] = entries;
    else if (account) update(account, { ...account.snap, storage: { [origin]: entries } });
  }
  return { ...live, storage };
}

// Puts the live session in the account that it belongs to, and returns the id of
// that account, or null when nobody knows whose it is.
function keepLive(site, entry, live) {
  let account = findLive(site, entry, live.cookies);
  const isNew = !account && isSomeoneNew(site, entry, live.cookies);
  if (isNew) account = newAccount(entry);
  const own = takeOwn(entry, live, account?.id ?? null);
  if (!account) return null;
  if (isNobody(site, entry, live) || session.isEmpty(own)) return account.id;

  if (isNew) entry.accounts.push(account);
  // Sites rotate their tokens, so the account gets the newest ones.
  update(account, own);
  account.name = nameNow(site, account, live.cookies);
  entry.active = account.id;
  return account.id;
}

function addressesOf({ accounts, origins, stale, interrupted }) {
  const saved = accounts.flatMap(({ snap }) => Object.entries(snap.storage));
  return {
    known: [...origins, ...Object.keys(stale), ...saved.filter(([, entries]) => entries.length).map(([origin]) => origin)],
    doubtful: interrupted ? [] : Object.keys(stale).filter((origin) => !origins.includes(origin)),
  };
}

async function noteOrigin(site, origin) {
  const sites = await vault.read();
  const entry = siteIn(sites, site);
  if (!entry.accounts.length || entry.origins.includes(origin)) return;
  entry.origins.push(origin);
  await vault.write(sites);
}

// Keeps the live session in its account and opens another one, or a new one when
// there is no `id`. Returns the addresses that still hold the data of an earlier
// account because they did not open. Once is enough for each of them.
async function replaceLive(site, id) {
  const sites = await vault.read();
  const entry = siteIn(sites, site);
  const target = id && accountIn(entry, id);

  return withPages(site, addressesOf(entry), async (getPages, origins, used, loadedFrom) => {
    const live = await session.capture(site, getPages);
    if (!entry.accounts.some(hasCopy) && (await session.isElsewhere(live, getPages))) throw new Error("NOT_COVERED");
    // Otherwise the browser can show the old account's pages again, for example on the way back, or data of it.
    const cleared = chrome.browsingData.removeCache({ origins: [...origins.union(loadedFrom)] }).catch(() => {});

    entry.origins = [...new Set([...entry.origins, ...used])];
    const owner = keepLive(site, entry, live);
    const before = structuredClone(entry);

    // Saved before anything is replaced: if the browser quits midway, no
    // account is marked active and so none can be overwritten by a half switch.
    // Only the addresses that are left alone still have a known owner then.
    const read = Object.keys(live.storage);
    const leftBy = (origin) => [origin, ownerOf(before, origin, owner)];
    const stale = Object.fromEntries([...origins].map((origin) => (read.includes(origin) ? [origin, null] : leftBy(origin))));
    Object.assign(entry, { active: null, interrupted: true, origins: [], stale });
    entry.accounts = entry.accounts.filter((a) => a === target || !isUnused(entry, a));
    const account = target ?? newAccount(entry);
    if (!target) entry.accounts.push(account);
    await vault.write(sites);

    let skipped;
    const previous = { id: owner, snap: live };
    late.watch(site, account, previous);
    try {
      const replaced = await session.apply(site, account.snap, read, getPages);
      skipped = [...origins.difference(replaced)].map(leftBy);
      Object.assign(entry, { active: account.id, interrupted: false, stale: Object.fromEntries(skipped) });
      await vault.write(sites);
    } catch (error) {
      late.watch(site, previous, previous);
      await session.apply(site, live, read, getPages, { undoing: true }).catch(() => {
        throw new Error("INTERRUPTED");
      });
      sites[site] = before;
      await vault.write(sites);
      throw error;
    }

    await cleared;
    return skipped.filter(([origin, whose]) => whose !== account.id && !(origin in before.stale)).map(([origin]) => origin);
  }).finally(() => session.markCookiesAsUsed(site));
}

// GitHub does not ask to sign in by itself.
async function openSignIn(site) {
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (site === "github.com" && (await siteOf(tab?.url ?? "")) === site) await chrome.tabs.update(tab.id, { url: "https://github.com/login" });
}

const operations = {
  status: () => version, // comes as soon as nothing else is going on

  async list({ site }) {
    const entry = siteIn(await vault.read(), site);
    const cookies = await session.siteCookies(site);
    const live = findLive(site, entry, cookies);
    const shown = entry.accounts.filter((a) => a === live || !isUnused(entry, a));
    const accounts = shown.map((a) => ({ id: a.id, name: a === live ? nameNow(site, a, cookies) : a.name }));
    // It gets its place in the list as soon as there is something to save about it.
    if (!live && isSomeoneNew(site, entry, cookies)) accounts.push({ id: null, name: nameNow(site, newAccount(entry), cookies) });
    return { accounts, active: live?.id ?? null };
  },

  switchTo: ({ site, id }) => replaceLive(site, id),

  async add({ site }) {
    const skipped = await replaceLive(site);
    await openSignIn(site);
    return skipped;
  },

  async rename({ site, id, name }) {
    const sites = await vault.read();
    const entry = siteIn(sites, site);
    const account = id ? accountIn(entry, id) : newAccount(entry);
    const chosen = name.trim().slice(0, 60);
    if (!chosen || chosen === account.name) return;
    const cookies = await session.siteCookies(site);
    const isLive = !id || account === findLive(site, entry, cookies);
    // The name is for the one who is signed in now, and not for somebody who signs in later by hand.
    if (isLive && !hasCopy(account)) account.snap = { ...EMPTY, cookies };
    account.name = chosen;
    delete account.auto;
    if (!id) {
      entry.accounts.push(account);
      Object.assign(entry, { active: account.id, interrupted: false });
    }
    await vault.write(sites);
  },

  async remove({ site, id }) {
    const sites = await vault.read();
    const entry = siteIn(sites, site);
    entry.accounts = entry.accounts.filter((a) => a.id !== id);
    if (entry.active === id) entry.active = null;
    await vault.write(sites);
  },

  // Accounts of version 1 also have older copies, and `changed` was the active one until its login was not recognised.
  async convert({ password }) {
    const sites = await vault.readWithPassword(password);
    for (const entry of Object.values(sites)) {
      if (!entry.interrupted) entry.active ??= entry.changed;
      delete entry.changed;
      for (const account of entry.accounts) delete account.previous;
    }
    await vault.write(sites);
  },

  wipe: () => vault.write({}),
};

const REPLACING = new Set(["add", "switchTo"]);

// One operation at a time, so two quick clicks cannot mix two sessions.
let queue = cleanUp().catch(() => {});
const enqueue = (work) => (queue = queue.then(work).catch(() => {}));

chrome.alarms.onAlarm.addListener(() => enqueue(cleanUp));

// Notes the address of every page and frame of a site as soon as it is there,
// because it can be gone before the next switch.
chrome.webNavigation.onCommitted.addListener(async ({ tabId, parentFrameId, url }) => {
  const tab = parentFrameId < 0 ? null : chrome.tabs.get(tabId).catch(() => null);
  const site = await siteOf(url);
  if (!site || !(await vault.has(site).catch(() => false)) || (await isHelperTab(tabId))) return;
  // In a page of another site, a frame has a storage of its own. The tab can be closed by now.
  const top = await siteOf((await tab)?.url ?? "");
  if (!top || top === site) enqueue(() => noteOrigin(site, new URL(url).origin));
});

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (!sender.url?.startsWith(chrome.runtime.getURL("")) || !Object.hasOwn(operations, message.op)) return;
  enqueue(async () => {
    const run = async () => operations[message.op](message);
    const reply = await run().then((data) => ({ data }), (error) => ({ error: error.message }));
    // The popup can be closed by now. It removes this when it does get the reply.
    if (REPLACING.has(message.op)) await chrome.storage.session.set({ missed: { site: message.site, ...reply } });
    respond(reply);
  });
  return true;
});
