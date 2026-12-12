# Working on Multi Agent Chat

These instructions apply to every contributor and coding agent.

1. Before editing, read [CHANGELOG.md](CHANGELOG.md), check the latest GitHub release and run `git status -sb`. Preserve unrelated work and existing user data.
2. Record user-visible changes under **Unreleased** in English and Korean in the same change. Mention compatibility and migration steps. For internal changes, describe the reason and checks in the commit. Keep credentials, personal paths, transcripts and private handoffs out of Git.
3. Run `npm run check:release`, `npm run typecheck`, `npm run lint`, `npm test` and `npm run build`. Use isolated data and fake tools for routine tests. Identify any real models used in explicitly requested live checks. State remaining gaps.
4. Use patch versions for fixes, minor versions for compatible features and major versions for incompatible changes. Only prepare a release when requested. Update both package files, move the notes into a dated version section and leave an empty Unreleased section.
5. After explicit publication approval, tag the tested commit with vMAJOR.MINOR.PATCH, push that commit and tag, and publish a stable GitHub Release from that section. Verify the remote commit, tag and latest release. Never move a published tag. An ordinary push does not trigger the app's update notification.

[Release history](CHANGELOG.md) records product changes. Git history identifies the exact revisions and the GitHub Releases page identifies published versions.
