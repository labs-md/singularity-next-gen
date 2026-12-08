const params = new URLSearchParams(location.search);
if (location.hash.length > 1) {
  localStorage.setItem("credential", location.hash.slice(1));
  history.replaceState(null, "", location.pathname + location.search);
}
const content = document.querySelector("#content");
const error = document.querySelector("#error");
let prior = "",
  signedOut = false,
  busy = false;
async function request(data) {
  const token = localStorage.getItem("credential");
  const res = await fetch("/desk", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + (token || ""),
    },
    body: JSON.stringify(data),
  });
  const result = await res.json();
  if (res.status === 401 && localStorage.getItem("credential") === token) signOut();
  if (localStorage.getItem("credential") !== token) throw new Error("Sign-in changed. Open your new link.");
  if (!res.ok) throw new Error(result.error);
  return result;
}
async function refresh() {
  if (busy || signedOut) return;
  busy = true;
  try {
    const result = await request({ op: "view", view: params.get("view"), id: params.get("id") });
    if (signedOut) return;
    if (result.html !== prior && !editingField()) {
      const drafts = new Map();
      for (const field of content.querySelectorAll("textarea,input:not([type=hidden])")) {
        if (field.type !== "checkbox" && field.value && field.value !== field.defaultValue)
          drafts.set(field.form.dataset.op + "/" + field.name, {
            value: field.value,
            version: field.form.elements.version?.value,
          });
      }
      content.innerHTML = result.html;
      for (const field of content.querySelectorAll("textarea,input:not([type=hidden])")) {
        const draft = drafts.get(field.form.dataset.op + "/" + field.name);
        if (draft !== undefined) {
          field.value = draft.value;
          if (draft.version !== undefined && field.form.elements.version)
            field.form.elements.version.value = draft.version;
        }
      }
      prior = result.html;
    }
    document.querySelector("#who").textContent = result.name;
    document.querySelector("#signout").hidden = false;
  } catch (e) {
    if (!signedOut) error.textContent = e.message;
  } finally {
    busy = false;
  }
}
function editingField() {
  const field = document.activeElement;
  return (
    content.contains(field) &&
    field.matches("textarea,input") &&
    (field.type === "checkbox"
      ? field.checked !== field.defaultChecked
      : field.value && field.value !== field.defaultValue)
  );
}
function signOut(clear = true) {
  signedOut = true;
  if (clear) localStorage.removeItem("credential");
  content.replaceChildren();
  document.querySelector("#who").textContent = "";
  document.querySelector("#signout").hidden = true;
  error.textContent = "Signed out. Open your new sign-in link.";
}
document.querySelector("#signout").onclick = () => signOut();
window.addEventListener("storage", (e) => {
  if (e.key === "credential") signOut(false);
});
const active = params.get("view") || "inbox";
document
  .querySelector(
    'header nav a[href^="?view=' +
      (["conversation", "all"].includes(active)
        ? "all"
        : ["inbox", "customer", "page", "score"].includes(active)
          ? active
          : "inbox") +
      '&"]',
  )
  .setAttribute("aria-current", "page");
content.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  if (form.dataset.op === "reset" && !confirm("Erase all sandbox conversations and issue new sign-in links?"))
    return;
  const data = Object.fromEntries(new FormData(form));
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await request({ ...data, op: form.dataset.op });
    form.reset();
    if (result.token) localStorage.setItem("credential", result.token);
    if (form.dataset.op === "write")
      location.search = new URLSearchParams({ view: "customer", id: data.customer });
    else if (result.held) location.search = "?view=inbox";
    else location.reload();
  } catch (e) {
    if (!signedOut) error.textContent = e.message;
    button.disabled = false;
  }
});
refresh();
setInterval(refresh, 2500);
