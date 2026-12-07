# Bundled plugin icon sources

Every top-level bundled plugin ships one package-local opaque 512×512 `assets/icon.png`. Third-party marks remain their owners’ property and identify their integrations; attribution does not grant trademark rights. Runtime never fetches these URLs.

## Uniform white presentation

All bundled identities, including native OpenClaw plugins, use a pure-white tile. Center the meaningful standalone artwork in approximately 70–80% of the canvas while preserving its aspect ratio, geometry, and intentional internal details. Avoid embedding a smaller colored app square inside a white border. Use dark or colored marks rather than white-on-white. Shared native/fallback identities use the same static red mascot from `ui/public/favicon.svg`, without its animation or a dark tile. Activity SVGs remain unchanged.

The complete 159-plugin inventory was refreshed against main `208132c299208871dbda7fe855aa0bbd9107ce9b` before normalization. Prior mixed-brand-square / near-black presentation is superseded. Official standalone vectors are preferred; existing main artwork is retained when already suitable. Where the only supplied raster has a plate, the table identifies its foreground extraction rather than claiming an unchanged official white-tile asset. Foreground geometry and optical sizing were reviewed in the complete inventory, not inferred from background color alone.

| Plugin        | Artwork source                                                 | Preparation                                                                                                       |
| ------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| active-memory | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| anthropic     | [source](https://cdn.simpleicons.org/anthropic)                | Latest-main artwork; remove near-white presentation matte, crop visible mark, center at 76% on opaque white.      |
| canvas        | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| device-pair   | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| file-transfer | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| github        | [GitHub mark][github-artwork], resized from 560×560 to 512×512 | Latest-main artwork; remove near-white presentation matte, crop visible mark, center at 76% on opaque white.      |
| linux-node    | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| memory-core   | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| memory-wiki   | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |
| webhooks      | [Shared OpenClaw mascot](../ui/public/favicon.svg)             | Shared red OpenClaw mascot, static pose without the app tile; all native/fallback families share identical bytes. |

[facetime-app]: https://apps.apple.com/us/app/facetime/id1110145091
[facetime-artwork]: https://is1-ssl.mzstatic.com/image/thumb/Purple221/v4/12/dc/9f/12dc9f48-b560-da8c-83af-7c8e80c4e2ee/facetimeCalistoga-0-0-1x_U007epad-0-1-0-85-220.png/512x512bb.jpg
[github-artwork]: https://github.githubassets.com/images/modules/logos_page/GitHub-Mark.png
[onnx-artwork]: https://www.npmjs.com/package/simple-icons/v/16.31.0
[typesafe-artwork]: https://framerusercontent.com/images/kcuF2BEp5XaVfkmFB634IPRKQH0.png
