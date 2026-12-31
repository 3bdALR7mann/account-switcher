// All saved accounts live in one AES-GCM encrypted blob in chrome.storage.local.
// Its key is a cookie of an address that does not exist, because the browser
// protects its cookies with the system's keychain. That makes the saved accounts
// as safe on disk as the one that is signed in.

const KEY = { url: "https://account-switcher.invalid/", name: "key" };
const KEY_LIFE = 400 * 24 * 3600; // seconds, and Chrome allows no more

const toB64 = (buffer) => new Uint8Array(buffer).toBase64();
const fromB64 = (text) => Uint8Array.fromBase64(text);
const through = (bytes, stream) => new Response(new Blob([bytes]).stream().pipeThrough(stream)).bytes();
const importKey = (raw) => crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);

// When there are too many cookies, the browser drops the ones that no request has
// used for long, and first of all what an extension has set, because that was never
// used. This request uses the cookies of an address, but nothing leaves the
// computer, because no browser connects to that port.
export const markAsUsed = (url) => fetch(Object.assign(new URL(url), { port: 1 }), { credentials: "include" }).catch(() => {});

async function savedKey() {
  const cookie = await chrome.cookies.get(KEY);
  return cookie && fromB64(cookie.value);
}

async function decrypt(key, { iv, data }) {
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64(iv) }, key, fromB64(data)));
  // Up to version 1.2 the text was not compressed, so it starts with a bracket.
  const isText = plain[0] === "{".charCodeAt();
  return JSON.parse(new TextDecoder().decode(isText ? plain : await through(plain, new DecompressionStream("gzip"))));
}

let names; // of the sites that have accounts

export async function read() {
  const { vault } = await chrome.storage.local.get("vault");
  if (vault?.salt) throw new Error("PASSWORD");
  const key = vault && (await savedKey());
  if (!key) return {}; // it goes when the user clears all cookies, and nothing can be read any more
  await markAsUsed(KEY.url);
  try {
    return await decrypt(await importKey(key), vault);
  } catch (error) {
    if (error.name === "OperationError") return {}; // it belongs to an older vault
    throw error;
  }
}

export async function write(sites) {
  const saved = await savedKey();
  const key = saved ?? crypto.getRandomValues(new Uint8Array(32));
  // Set again every time, so it does not expire.
  const expirationDate = Date.now() / 1000 + KEY_LIFE;
  await chrome.cookies.set({ ...KEY, value: toB64(key), secure: true, httpOnly: true, sameSite: "strict", expirationDate });
  // A new cookie can take half a minute to reach the disk, and without the key
  // everything is lost. When one is removed, the browser writes all of them at once.
  if (!saved) await chrome.cookies.remove({ ...KEY, name: "none" });
  await markAsUsed(KEY.url);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = await through(JSON.stringify(sites), new CompressionStream("gzip"));
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await importKey(key), plain);
  await chrome.storage.local.set({ vault: { iv: toB64(iv), data: toB64(data) } });
  names = Object.keys(sites);
}

export const has = async (site) => (names ??= Object.keys(await read())).includes(site);

// Up to version 1.3 the key came from a password, which is needed one last time.
export async function readWithPassword(password) {
  const { vault } = await chrome.storage.local.get("vault");
  const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveKey"]);
  const how = { name: "PBKDF2", hash: "SHA-256", salt: fromB64(vault.salt), iterations: 600_000 };
  const key = await crypto.subtle.deriveKey(how, base, { name: "AES-GCM", length: 256 }, false, ["decrypt"]);
  return decrypt(key, vault).catch(() => {
    throw new Error("WRONG_PASSWORD");
  });
}
