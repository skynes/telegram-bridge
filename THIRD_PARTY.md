# Third-party software

The MIT license in LICENSE covers the original code of this project. Dependencies
retain their own licenses. The source checkout does not bundle node_modules.
See package-lock.json for the complete pinned dependency tree.

Direct dependencies (license metadata from the lockfile):

- `prebuilt-tdlib` 0.1008067.0 - MIT
- `qrcode` 1.5.4 - MIT
- `tdl` 8.1.0 - MIT

Before redistributing a build or container, include applicable license texts
and notices for the exact packages, native libraries and base image shipped.
[TDLib](https://github.com/tdlib/td) uses the Boost Software License 1.0.
Review the platform-specific binaries and bundled libraries separately from the
JavaScript wrapper. This project is not an official Telegram product.
