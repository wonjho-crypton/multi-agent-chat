const conf = tool === "claude" ? process.env.CLAUDE_CONFIG_DIR ?? "" : tool === "codex" ? process.env.CODEX_HOME ?? "" : "";
const statefile = conf ? path.join(conf, "fake-state") : path.join(dir, `state-${tool}`);
const state = read(statefile, "out").trim() || "out";
const mode = read(path.join(dir, `mode-${tool}`), "ok").trim();
append(path.join(dir, "calls"), `${tool}|${args.join(" ")}|${conf}\n`);
const cmd = `${tool} ${args.join(" ")}`;
if (["claude auth status", "codex login status", "agy login --status"].includes(cmd)) {
  if (state === "in") {
    if (tool === "claude") out('{"loggedIn":true,"email":"someone@example.invalid","orgName":"Example Org"}\n');
    if (tool === "agy") out("Signed in as someone@example.invalid\n");
    process.exit(0);
  }
  if (tool === "claude") out('{"loggedIn":false}\n');
  process.exit(1);
}
if (["claude auth login", "codex login", "agy login"].includes(cmd)) {
  out(`Opening the browser. If it does not open, visit https://login.example.invalid/start?tool=${tool}\n`);
  waitFile(path.join(dir, `go-${tool}`));
  fs.rmSync(path.join(dir, `go-${tool}`), { force: true });
  write(statefile, "in\n");
  out("Logged in as someone@example.invalid\n");
  process.exit(0);
}
if (["claude auth logout", "codex logout", "agy logout"].includes(cmd)) {
  if (mode === "logout-fail") { err("Could not sign out someone@example.invalid\n"); process.exit(4); }
  write(statefile, "out\n");
  out("Logged out someone@example.invalid\n");
  process.exit(0);
}
process.exit(64);
