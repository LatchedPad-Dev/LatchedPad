# Latch release signing

Status: the tool is built and tested, and the signing keys were made on 2026-12-04 on ops-host (the web host is web-host). `pubkeys.json` holds the public keys; a test manifest signed with them verified with both signatures, and a changed file failed the check. From the first signed deploy on, every deploy of latchedpad.com gets a manifest: the SHA-256 of every file the site serves, signed with Ed25519 and with ML-DSA-65 (FIPS 204) over one message that starts `latchedpad/release/v1`. A check passes only when both signatures and every file match.

- `release.mjs` keygen, hash, sign, verify. Seeds are fresh random bytes.
- `pubkeys.json` the public keys. Keep them in this repository so anyone can check the live site against them.
- `sign-release.sh` signs the live site after a deploy. Hashes come from the web host, the seeds stay on a separate machine.
- `install.sh` installs the tool with pinned dependencies on both hosts.

Check the live site:

```
cd release && npm ci
curl -s https://latchedpad.com/release/manifest.json > manifest.json
node release.mjs verify manifest.json https://latchedpad.com
```

Two builds from the same commit and lockfile produce identical files (checked on 2026-12-04: 18 of 18 identical), so a build can be repeated and compared with the manifest.

The ML-DSA-65 signature protects the integrity of the published files. It does not change how wallets or contracts sign.
