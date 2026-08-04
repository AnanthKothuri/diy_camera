# Expo HAS CHANGED

Read the exact versioned docs before writing any code.

**This project is pinned to SDK 54**, and not by accident: the App Store build of Expo Go is stuck
there, so a newer SDK cannot be loaded on the phone at all. Use
https://docs.expo.dev/versions/v54.0.0/ — the `latest` docs describe APIs this project cannot run.

Two APIs in particular changed shape recently and are easy to get wrong from memory:

- `expo-file-system` v19 is the object API (`new File(Paths.document, name)`, `file.write(bytes)`),
  synchronous. The old `FileSystem.writeAsStringAsync` style now lives at `expo-file-system/legacy`.
- `@shopify/react-native-skia` is bundled *inside* Expo Go, so its version is fixed by the SDK.
  Install with `npx expo install`, never plain `npm install`, or the native side will not match.
