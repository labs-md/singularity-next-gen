const params = new URLSearchParams(location.search);
if (location.hash.length > 1) {
  sessionStorage.setItem("credential", location.hash.slice(1));
  history.replaceState(null, "", location.pathname + location.search);
}
const content = document.querySelector("#content");
const error = document.querySelector("#error");
let prior = "",
  editing = false,
  busy = false;
async function request(data) {
  const res = await fetch("/desk", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + (sessionStorage.getItem("credential") || ""),
    },
    body: JSON.stringify(data),
  });
  const result = await res.json();
  if (!res.ok) throw new Error(result.error);
  return result;
}
async function refresh() {
  if (
    busy ||
    editing ||
    (content.contains(document.activeElement) && document.activeElement.matches("input,textarea,button"))
  )
    return;
  busy = true;
  try {
    const result = await request({ op: "view", view: params.get("view"), id: params.get("id") });
    if (result.html !== prior && !editing) {
      content.innerHTML = result.html;
      prior = result.html;
    }
    document.querySelector("#who").textContent = result.name;
  } catch (e) {
    error.textContent = e.message;
  } finally {
    busy = false;
  }
}
content.addEventListener("input", () => {
  editing = true;
});
content.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const data = Object.fromEntries(new FormData(form));
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const result = await request({ ...data, op: form.dataset.op });
    if (result.token) sessionStorage.setItem("credential", result.token);
    if (form.dataset.op === "write")
      location.search = new URLSearchParams({ view: "customer", id: data.customer });
    else if (result.held) location.search = "?view=inbox";
    else location.reload();
  } catch (e) {
    error.textContent = e.message;
    button.disabled = false;
  }
});
refresh();
setInterval(refresh, 2500);
