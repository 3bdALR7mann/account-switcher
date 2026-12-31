import { siteOf } from "./site.js";
import version from "./version.js";

const back = document.getElementById("back");
const title = document.getElementById("site");
const view = document.getElementById("view");
const messageBox = document.getElementById("message");

const ERRORS = {
  TAB_BUSY: "فيه كلام ما انحفظ في صفحة من الموقع. احفظه وجرّب مرة ثانية.",
  WINDOW_OPEN: "سكّر النافذة الثانية اللي فتحها الموقع، وجرّب مرة ثانية.",
  UNREACHABLE: "الموقع ما يفتح الحين. تأكد من النت.",
  NOT_COVERED: "هالموقع ما ينفع معه التبديل.",
  WRONG_PASSWORD: "كلمة السر غلط.",
};
const FAILED = "ما ضبط. جرّب مرة ثانية.";
// Of the round faces. Blue is missing, because here it means "open" or "press me".
const HUES = [275, 28, 160, 335, 95, 50];

async function call(op, message) {
  const { data, error } = await chrome.runtime.sendMessage({ op, ...message });
  if (error) throw new Error(error);
  return data;
}

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function say(text, className) {
  messageBox.textContent = text;
  messageBox.className = className;
}

function show(content, { canGoBack = false } = {}) {
  back.hidden = !canGoBack;
  view.replaceChildren(content);
  say("");
}

// Runs an action and shows the list again. What it returns is worth knowing, but nothing went wrong.
async function act(action) {
  document.body.inert = true;
  document.body.ariaBusy = "true";
  say("");
  try {
    const note = await action();
    await render();
    say(note ?? "", "note");
  } catch (error) {
    if (!view.querySelector("form")) await render().catch(() => {});
    say(ERRORS[error.message] ?? FAILED, "error");
  } finally {
    document.body.inert = false;
    document.body.ariaBusy = "false";
    view.querySelector("input")?.select();
  }
}

const noteOn = (skipped) => {
  const hosts = skipped.map((origin) => new URL(origin).host).join("، ");
  return hosts && `ما فتح ${hosts}. يمكن حسابك القديم للحين مفتوح هناك.`;
};

// Opens another account and closes the popup, unless there is something to know.
function open(item, op, message) {
  item.classList.add("busy");
  return act(async () => {
    try {
      const note = noteOn(await call(op, message));
      if (!note) setTimeout(close, 400);
      return note;
    } finally {
      await chrome.storage.session.remove("missed");
    }
  });
}

function row(name, face, hue, onclick) {
  const pick = el("button", { className: "pick" }, el("span", { className: "face", textContent: face, ariaHidden: "true" }), el("bdi", { textContent: name }));
  const item = el("li", {}, pick);
  item.style.setProperty("--hue", hue);
  pick.onclick = () => onclick(item);
  return item;
}

// The number of an account without a name, or the first letter of the name.
const faceOf = (name) => (name.match(/^حساب (\d+)$/)?.[1] ?? name.replace(/^ال/, "").match(/[\p{L}\p{N}]/u)?.[0] ?? "").toUpperCase();

function accountRow(site, account, { active, accounts }, hue) {
  const { id, name } = account;
  const isActive = id === active;
  const item = row(name, faceOf(name), hue, (item) => (isActive ? close() : open(item, "switchTo", { site, id })));
  if (isActive) item.ariaCurrent = item.firstChild.ariaCurrent = "true";
  const edit = () => editView(site, account, isActive, accounts.length);
  item.append(el("button", { className: "edit", textContent: "تعديل", ariaLabel: `تعديل ${name}`, onclick: edit }));
  item.oncontextmenu = (event) => {
    event.preventDefault();
    edit();
  };
  return item;
}

// For what cannot be undone.
function askView(question, label, action) {
  const cancel = el("button", { type: "button", textContent: "إلغاء", onclick: () => act(() => {}) });
  const confirm = el("button", { type: "button", className: "danger", textContent: label, onclick: () => act(action) });
  show(el("form", { className: "ask" }, el("p", { textContent: question }), cancel, confirm));
  cancel.focus();
}

function editView(site, { id, name }, isActive, count) {
  const field = el("input", { value: name, maxLength: 60, dir: "auto", autocomplete: "off", placeholder: "اسم الحساب", ariaLabel: "اسم الحساب" });
  const form = el("form", {}, field, el("button", { className: "main", textContent: "حفظ" }));
  const remove = () => askView(`تحذف \u2068${name}\u2069 من القائمة؟`, "حذف", () => call("remove", { site, id }));
  if (!isActive) form.append(el("button", { type: "button", className: "danger", textContent: "حذف", onclick: remove }));
  else if (count > 1) form.append(el("p", { className: "note", textContent: "عشان تحذفه، بدّل لحساب ثاني." }));
  form.onsubmit = (event) => {
    event.preventDefault();
    act(() => call("rename", { site, id, name: field.value }));
  };
  show(form, { canGoBack: true });
  field.select();
}

// Up to version 1.3 the accounts were locked with a password.
function passwordView() {
  const field = el("input", { type: "password", required: true, placeholder: "كلمة السر", ariaLabel: "كلمة السر" });
  const startAnew = () => askView("تمسح كل الحسابات المحفوظة؟", "امسح", () => call("wipe"));
  const form = el("form", {},
    el("p", { textContent: "اكتب كلمة سر الإضافة لآخر مرة." }),
    field,
    el("button", { className: "main", textContent: "كمّل" }),
    el("button", { type: "button", textContent: "نسيتها، ابدأ من جديد", onclick: startAnew }),
  );
  form.onsubmit = (event) => {
    event.preventDefault();
    act(async () => {
      // The browser asks only when it still keeps version 1 to a few websites.
      await chrome.permissions.request({ origins: ["*://*/*"] }).catch(() => {});
      await call("convert", { password: field.value });
    });
  };
  show(form);
}

async function currentSite() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return siteOf(tab?.url || tab?.pendingUrl || "");
}

async function render() {
  const site = await currentSite();
  title.textContent = site ?? "";
  if (!site) return show(el("p", { textContent: "افتح الموقع اللي تبي تبدّل فيه." }));
  let list;
  try {
    list = await call("list", { site });
  } catch (error) {
    if (error.message !== "PASSWORD") throw error;
    title.textContent = "";
    return passwordView();
  }
  const rows = list.accounts.map((account, i) => accountRow(site, account, list, HUES[i % HUES.length]));
  const add = row("أضف حساب", "", 0, (item) => open(item, "add", { site }));
  add.className = "add";
  show(el("ul", {}, ...rows, add));
}

back.onclick = () => act(() => {});

// The second click of a double click would press what the first one has brought under the mouse.
addEventListener("click", (event) => {
  if (event.detail < 2) return;
  event.preventDefault();
  event.stopPropagation();
}, true);

act(async () => {
  // The files on disk can be newer than the running worker. It answers as soon
  // as no switch is under way, so none is cut short.
  if ((await call("status")) !== version) chrome.runtime.reload();

  // A switch goes on when the popup is closed, and then nobody has seen the result.
  const { missed } = await chrome.storage.session.get("missed");
  if (missed?.site !== (await currentSite())) return "";
  await chrome.storage.session.remove("missed");
  if (missed.error) throw new Error(missed.error);
  return noteOn(missed.data);
});
