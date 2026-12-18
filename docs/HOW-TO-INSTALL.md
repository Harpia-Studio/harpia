# How to install Harpia

Download the latest Harpia Desktop installer from the [GitHub Releases page](https://github.com/Harpia-Studio/harpia/releases/latest). Every release ships binaries for Apple Silicon macOS, Linux x64, and Windows x64, along with the update manifests that power in-app updates.

| Platform | Architecture                | Installer file                                           | Update format             |
| -------- | --------------------------- | -------------------------------------------------------- | ------------------------- |
| macOS    | Apple Silicon (M1 or newer) | `Harpia-<version>-arm64.dmg`                             | `latest-mac.yml` + `.zip` |
| Linux    | x64                         | `Harpia-x86_64.AppImage` or `Harpia-<version>-amd64.deb` | `latest-linux.yml`        |
| Windows  | x64                         | `Harpia-<version>-x64.exe`                               | `latest.yml`              |

## macOS (Apple Silicon)

Harpia Desktop currently builds for Apple Silicon Macs (M1, M2, M3, M4, and newer). Intel macOS (`x64`) is not included in the automated desktop builds yet.

1. Open the [latest release](https://github.com/Harpia-Studio/harpia/releases/latest) and download `Harpia-<version>-arm64.dmg`.
2. Double-click the `.dmg` file and drag `Harpia.app` into `/Applications`.
3. Eject the mounted disk image from Finder before launching Harpia. Running the app directly from `/Volumes/` blocks in-app updates because a mounted `.dmg` is read-only.

Because macOS builds are currently ad-hoc signed (without an Apple Developer certificate), macOS Gatekeeper flags the downloaded app on first launch and may tell you that Harpia is damaged or cannot be opened. Clear the quarantine attribute once in Terminal before opening it:

```sh
xattr -cr /Applications/Harpia.app
```

After running that command, open Harpia from `/Applications` or Spotlight as usual. If you prefer not to use Terminal, try opening Harpia once, then open System Settings, go to Privacy & Security, scroll to the security notice at the bottom, and click Open Anyway.

You only need to clear quarantine on the first install. When a new version ships on GitHub Releases, Harpia notifies you inside the app. Clicking the update button downloads the `.zip` archive, verifies its SHA-512 checksum against `latest-mac.yml`, swaps `/Applications/Harpia.app` cleanly (rolling back to the previous copy if anything fails), strips quarantine from the new bundle, and relaunches Harpia.

## Linux (x64)

You can install Harpia on Linux as an AppImage (works on most distributions) or as a `.deb` package on Ubuntu and Debian.

For the AppImage, download `Harpia-x86_64.AppImage` from the [latest release](https://github.com/Harpia-Studio/harpia/releases/latest), make it executable, and run it:

```sh
chmod +x Harpia-x86_64.AppImage
./Harpia-x86_64.AppImage
```

Keep the AppImage in a writable folder such as `~/Applications` so in-app updates can replace it in place.

For Ubuntu or Debian, download `Harpia-<version>-amd64.deb` and install it with `apt`:

```sh
sudo apt install ./Harpia-0.1.16-amd64.deb
```

Replace `0.1.16` with the version you downloaded. When a new `.deb` release arrives, Harpia downloads it in the background and prompts for your password to run the package update.

## Windows (x64)

Download `Harpia-<version>-x64.exe` from the [latest release](https://github.com/Harpia-Studio/harpia/releases/latest) and double-click it to run the NSIS installer.

Windows builds are not signed with Azure Trusted Signing yet, so Windows Defender SmartScreen will show an unrecognized-app warning the first time you run the installer. Click More info, then click Run anyway.

Once installed, Harpia checks GitHub Releases automatically and downloads new `.exe` updates in the background. Clicking Restart to update runs the installer and reopens the app on the new version.

## Running from source

If you want to hack on Harpia locally instead of installing a release binary, follow the development setup in [README.md](./README.md#getting-started).
