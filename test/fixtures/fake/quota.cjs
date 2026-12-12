const cmd = `${tool} ${args.join(" ")}`;
if (cmd === "claude auth status") { out('{"loggedIn":true,"email":"someone@example.invalid"}\n'); process.exit(0); }
if (cmd === "codex login status") { err("Logged in using ChatGPT\n"); process.exit(0); }
if (cmd === "agy login --status") {
  if (read(path.join(dir, "state-agy")).trim() === "out") process.exit(1);
  out("Signed in as someone@example.invalid\n");
  process.exit(0);
}
if (cmd === "agy usage --json") {
  append(path.join(dir, "usage-calls"), "call\n");
  sleep((parseFloat(read(path.join(dir, "usage-delay"), "0")) || 0) * 1000);
  if (!exists(path.join(dir, "usage.json"))) { err("no usage for someone@example.invalid\n"); process.exit(2); }
  out(read(path.join(dir, "usage.json")));
  process.exit(0);
}
process.exit(64);
