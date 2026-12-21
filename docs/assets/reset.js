// Demo helper: removes this account's OAuth approvals and signs the browser out.
import { $, refuseFraming, supabaseClient, setEmail } from "./ui.js";

const supabase = supabaseClient(false);
const log = (text, kind = "") => {
  const li = document.createElement("li");
  li.textContent = text;
  if (kind) li.className = kind;
  $("log").append(li);
};

async function showWho() {
  const { data: { session } } = await supabase.auth.getSession();
  const user = session ? (await supabase.auth.getUser()).data.user : null;
  $("who").hidden = !user;
  if (user) { setEmail($("who-email"), user.email); $("who-initial").textContent = user.email.charAt(0); }
  return user;
}

$("btn-reset").addEventListener("click", async () => {
  const btn = $("btn-reset");
  btn.disabled = true;
  $("log").replaceChildren();
  const user = await showWho();
  if (!user) {
    log("This browser isn't signed in to AndrewAI, so there's nothing to reset here.");
    log("If ChatGPT still skips the Allow screen, connect once so you sign in on this browser, then run this reset again.");
    btn.disabled = false;
    return;
  }
  const { data: grants, error } = await supabase.auth.oauth.listGrants();
  if (error) log(`Couldn't list approvals: ${error.message}`);
  for (const g of grants ?? []) {
    const clientId = g.client?.id ?? g.client_id;
    const name = g.client?.name ?? clientId;
    const { error: err } = await supabase.auth.oauth.revokeGrant({ clientId });
    log(err ? `Couldn't remove ${name}: ${err.message}` : `Removed approval for ${name}`);
  }
  if (!error && !grants?.length) log("No saved approvals found.");
  await supabase.auth.signOut({ scope: "local" });
  $("who").hidden = true;
  log("Signed out. Done. Now disconnect AndrewAI in ChatGPT and connect again.");
  btn.disabled = false;
});

if (!refuseFraming()) showWho();
