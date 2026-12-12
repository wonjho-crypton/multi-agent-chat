const state = read(path.join(dir, `state-${tool}`), "out").trim() || "out";
const mode = read(path.join(dir, `mode-${tool}`), "ok").trim();
const cmd = `${tool} ${args.join(" ")}`;
if (["claude auth status", "codex login status", "agy login --status"].includes(cmd)) {
  if (mode === "status-hang") sleep(30000);
  if (state === "in") {
    if (tool === "claude") out('{"loggedIn":true,"email":"someone@example.invalid","orgName":"Example Org","subscriptionType":"max"}\n');
    if (tool === "codex") err("Logged in using ChatGPT\n");
    if (tool === "agy") out("Signed in as someone@example.invalid (Google OAuth).\n");
    process.exit(0);
  }
  if (tool === "claude") out('{"loggedIn":false,"authMethod":"none"}\n');
  if (tool === "codex") err("Not logged in\n");
  process.exit(1);
}
if (["claude auth login", "codex login", "agy login"].includes(cmd)) {
  append(path.join(dir, `logins-${tool}`), "start\n");
  write(path.join(dir, `pid-${tool}`), `${process.pid}\n`);
  out(`Opening the browser. If it does not open, visit https://login.example.invalid/start?tool=${tool}\n`);
  if (mode === "fail") { err("Sign-in was denied for someone@example.invalid\n"); process.exit(3); }
  if (mode === "login-hang") { sleep(30000); process.exit(0); }
  waitFile(path.join(dir, `go-${tool}`));
  write(path.join(dir, `state-${tool}`), "in\n");
  out("Logged in as someone@example.invalid\n");
  process.exit(0);
}
process.exit(64);
