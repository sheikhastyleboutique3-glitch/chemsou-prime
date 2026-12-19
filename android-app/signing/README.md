# APK signing key

`chemsou-prime.p12` signs every APK build, so a newer APK installs over the old one without uninstalling.

- Alias: `chemsou`
- Password: `chemsou-prime-apk`

⚠️ This key is public (it's in this public repository). Anyone could build an APK signed with the same key.
Only install the APK from this repository's Releases page.
For stronger protection, make the repository private, or move the key to GitHub Actions secrets
(`CP_KEYSTORE_B64`, `CP_KEYSTORE_PASS`) — the workflow uses those automatically when they exist.
