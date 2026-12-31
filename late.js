// A request can outlive its page, so the answer to one from before a switch can
// come after it. What it sets would replace cookies of the account that is open
// now, even its login. This notices what such an answer changes, and takes it back.
import { belongsTo, cookieId, isAlive, setCookie } from "./session.js";
import { siteOf } from "./site.js";

// Nearly as long as the browser lets such a request live, and this worker when it has nothing to do.
const WATCH = 25000;
// An answer and the changes that it makes are reported much closer together than this.
const MOMENT = 250;
// But now and then, as when many tabs load, the browser takes this long to do what an answer asks for.
const LAG = 3000;

// For each site where another account was opened a moment ago:
// open: that account, and `first`: the one that was open before.
// requests: for each request, the account that was open when it was sent, the time,
//   the cookies that went along but were not right (strange), the logins that did
//   not go along but should have (missing), and whether it went without any cookie
//   because of that (isBare).
// right: the cookies as they should be, by id.
// expected: what the answers to requests of the open account are about to change.
// unwanted: the same for late answers. It is empty when the browser does not tell.
// doubts: all other changes of the last moment, so by a script or by a late answer.
// logins: the ones of an HttpOnly cookie, which no script can change. The text is
//   what came, or what went if it was removed.
// lateAt: when the last late answer came.
// back: what is being put back right now.
const watches = new Map();
let timer;

const { onBeforeRequest, onSendHeaders, onHeadersReceived } = chrome.webRequest;
const ALL = { urls: ["*://*/*"] };
const listeners = [
  [onBeforeRequest, onRequest, ALL, ["extraHeaders"]],
  [onSendHeaders, onSent, ALL, ["requestHeaders", "extraHeaders"]],
  [onHeadersReceived, onAnswer, ALL, ["responseHeaders", "extraHeaders"]],
  [chrome.cookies.onChanged, onChange],
];

const asText = (c) => `${c.name}=${c.value}`;
const valuesOf = (headers, wanted) => headers.filter(({ name }) => name.toLowerCase() === wanted).map(({ value = "" }) => value);

// Takes the first one that fits out of the list.
function take(list, fits) {
  const i = list.findIndex(fits);
  return i < 0 ? undefined : list.splice(i, 1)[0];
}

// What a Set-Cookie header asks for, read in the way that Chrome does it.
function read(header, { hostname, pathname }) {
  const [[name, value], ...rest] = header.split(";").map((part) => part.split(/=(.*)/s).map((text) => text.trim()));
  const { domain, path, expires, "max-age": age } = Object.fromEntries(rest.map(([key, text]) => [key.toLowerCase(), text]));
  const isShared = domain && /\.\D/.test(hostname); // not for an address like 127.0.0.1
  const isPast = /[a-z]{3}.*\d:\d/i.test(expires) && Date.parse(expires) <= Date.now();
  const wanted = {
    name,
    value,
    domain: isShared ? "." + URL.parse("https://" + domain.replace(/^\./, ""))?.hostname : hostname,
    path: path?.startsWith("/") ? path : pathname.slice(0, pathname.lastIndexOf("/")) || "/",
  };
  return { ...wanted, id: cookieId(wanted), isRemoval: age ? age <= 0 : isPast };
}

function label(requestId, whose) {
  for (const watch of watches.values()) {
    if (!watch.requests.has(requestId)) watch.requests.set(requestId, { sender: watch[whose], sentAt: 0, strange: [], missing: [] });
  }
}

// A request that is redirected keeps its id, and so its first label. But when another
// account is open by then, it goes on with the cookies of that one, and is nobody's.
function onRequest({ requestId }) {
  label(requestId, "open");
  for (const { open, requests } of watches.values()) {
    const request = requests.get(requestId);
    if (request.sender !== open) request.sender = undefined;
  }
}

// Whether the browser sends this cookie to this address.
const goesTo = ({ domain, hostOnly, path }, { hostname, pathname }) =>
  (hostOnly ? hostname === domain : `.${hostname}`.endsWith(domain)) && `${pathname}/`.startsWith(path.replace(/\/?$/, "/"));

async function onSent({ requestId, url, type, requestHeaders }) {
  const watch = watches.get(await siteOf(url));
  const request = watch?.requests.get(requestId);
  if (!request) return;
  settle(watch, Date.now() - MOMENT);
  const right = [...watch.right.values()];
  const sent = valuesOf(requestHeaders, "cookie").flatMap((value) => value.split("; "));
  const own = new Set([...right, ...watch.expected].map(asText));
  const isMissing = (c) => c.httpOnly && goesTo(c, new URL(url)) && !sent.some((text) => text.startsWith(`${c.name}=`));
  const missing = right.filter(isMissing).map(asText);
  watch.requests.set(requestId, {
    ...request,
    sentAt: Date.now(),
    strange: [...request.strange, ...sent.filter((text) => !own.has(text))],
    missing: [...request.missing, ...missing],
    isBare: type !== "main_frame" && missing.length > 0 && !sent.length,
  });
}

// A page of the open account can send something in the moment before its login is
// put back. The answer to that is about somebody else, or for a visitor.
const isAstray = ({ logins }, { sentAt, strange, missing }) =>
  logins.some(({ at, text, removed, isLate }) => isLate && Math.abs(sentAt - at) < MOMENT && (removed ? missing : strange).includes(text));

// The browser reports an answer first, and then what it changes. It can only be the
// other way round when the request is from before the watching.
async function onAnswer({ requestId, url, responseHeaders }) {
  const site = await siteOf(url);
  label(requestId, "first");
  const watch = watches.get(site);
  if (!watch) return;
  const at = Date.now();
  const request = watch.requests.get(requestId);
  const asked = valuesOf(responseHeaders, "set-cookie").map((header) => ({ ...request, ...read(header, new URL(url)), at }));
  if (request.sender !== watch.open || isAstray(watch, request)) {
    watch.lateAt = at;
    watch.unwanted.push(...asked);
    takeBack(watch);
    return;
  }
  // Chrome does not take any cookies from the answer either.
  if (request.isBare) return;
  for (const wanted of asked) {
    // What came with the request does not become right by setting it again, and what is not there cannot be removed.
    const isThere = watch.right.has(wanted.id) || watch.expected.some(({ id }) => id === wanted.id);
    if (wanted.isRemoval ? isThere : !request.strange.includes(asText(wanted))) watch.expected.push(wanted);
  }
}

async function onChange({ cookie, removed, cause }) {
  if (cause === "overwrite") return; // the new one comes next
  const at = Date.now();
  const id = cookieId(cookie);
  const value = removed ? undefined : cookie.value;
  for (const [site, watch] of watches) {
    if (!(await belongsTo(site, cookie))) continue;
    settle(watch, at - MOMENT);
    const change = { id, cookie, removed, at };
    const own = watch.right.get(id);
    const others = watch.doubts.filter((doubt) => doubt.id !== id);
    if (take(watch.back, (key) => key === (removed ? id : id + value))) {
      // This was done below, but the open account can have got a newer one just before it.
      if (own?.value !== value) putRight(watch, change);
    } else if (removed && cause !== "expired_overwrite" && own?.value !== cookie.value) {
      // The switch itself removes what was there before.
      watch.doubts = others;
    } else if (isExplained(watch, change) || own?.value === value) {
      watch.doubts = others;
      accept(watch, change);
    } else {
      watch.doubts.push(change);
      if (cookie.httpOnly || own?.httpOnly) watch.logins.push({ at, removed, text: asText(removed ? own : cookie) });
      if (take(watch.unwanted, isFor(change))) watch.lateAt = at;
      if (at - watch.lateAt < MOMENT) takeBack(watch);
    }
  }
}

// Finds what an answer has asked for by the change that comes of it.
const isFor = ({ id, cookie, removed, at }) => (wanted) =>
  at - wanted.at < LAG && (removed ? wanted.isRemoval && wanted.id === id : asText(wanted) === asText(cookie));

// Each thing that an answer asks for explains one change.
function isExplained(watch, change) {
  const reason = take(watch.expected, isFor(change));
  return reason && !isAstray(watch, reason);
}

function accept({ right }, { id, cookie, removed }) {
  if (removed) right.delete(id);
  else right.set(id, cookie);
}

// The changes from before this time were not by a late answer.
function settle(watch, time) {
  for (const doubt of watch.doubts) if (doubt.at < time) accept(watch, doubt);
  watch.doubts = watch.doubts.filter(({ at }) => at >= time);
}

// Does nothing as long as only cookies have changed that a script can change too.
function takeBack(watch) {
  const start = watch.lateAt - MOMENT;
  const logins = watch.logins.filter(({ at }) => at >= start);
  if (!logins.length) return;
  for (const login of logins) login.isLate = true;
  settle(watch, start);
  const wrong = new Map(watch.doubts.map((change) => [change.id, change]));
  watch.doubts = [];
  for (const change of wrong.values()) putRight(watch, change);
}

function putRight({ right, back }, { id, cookie, removed }) {
  const own = right.get(id);
  if (own) {
    back.push(id + own.value);
    setCookie(own);
  } else if (!removed) {
    back.push(id);
    // Removing it by its name would also remove others of that name, from another path or for the whole domain.
    setCookie({ ...cookie, session: false, expirationDate: 1 });
  }
}

// `to` is the account that is opened, and `from` the one before it. It has to be
// called while the site is still paused, because it only knows the requests that
// are sent from then on.
export function watch(site, to, from) {
  const { requests = new Map(), first = from.id, logins = [] } = watches.get(site) ?? {};
  watches.set(site, {
    open: to.id,
    first,
    requests,
    right: new Map(to.snap.cookies.filter(isAlive).map((c) => [cookieId(c), c])),
    expected: [],
    unwanted: [],
    doubts: [],
    logins,
    lateAt: 0,
    back: [],
  });
  if (!timer) for (const [event, ...how] of listeners) event.addListener(...how);
  clearTimeout(timer);
  timer = setTimeout(stop, WATCH);
}

function stop() {
  timer = undefined;
  watches.clear();
  for (const [event, listener] of listeners) event.removeListener(listener);
}
