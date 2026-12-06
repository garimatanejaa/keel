# Releasing

npm is the single source of truth.

- **npm**: `release.yml` runs on every push to `main`. When `package.json` has a version npm doesn't have yet,
  it installs, tests, publishes `@garimatanejaa/keel` (trusted publishing, no token) and creates the `v<version>` tag and GitHub release.
  Any other push to main releases nothing.
- **People on the CLI**: `keel update` installs the latest. Keel also prints a one-line notice, at most once a day,
  when a newer version is on npm (off in CI, without a terminal, or with `KEEL_NO_UPDATE_CHECK=1`).
- **Claude Code plugin**: installs straight from this repo's `main`. `npm version` copies the version into
  `.claude-plugin/plugin.json`, so plugin users see the update too. The plugin calls the `keel` CLI, so they update that with `keel update`.

## Every release

    npm run release -- patch      # or minor / major: tests, bumps version (+ plugin.json), commits, tags
    git push --follow-tags        # pushing main is what releases; the tag push is harmless

## One-time setup

1. Make `garimatanejaa/keel` public (npm provenance and plugin installs need it).
2. First npm publish by hand, logged in to npm as you (needs 2FA):

       npm run build && npm publish --access public

3. Allow this repo's `release.yml` to publish (npm >= 11.15, asks for 2FA):

       npm trust github @garimatanejaa/keel --file release.yml --repo garimatanejaa/keel --allow-publish -y

   Then on npmjs.com, @garimatanejaa/keel, Settings, Publishing access, choose
   "Require two-factor authentication and disallow tokens".
