# Third-Party Notices

Aerie includes, ports, or depends on third-party software and data. The
notices below apply in addition to the Aerie [LICENSE](LICENSE).

## AMD FidelityFX Super Resolution 1.0

`web/src/lib/upscaler.ts` contains a WebGL2/GLSL port of the EASU and RCAS
passes from `ffx_fsr1.h`, part of
[AMD FidelityFX Super Resolution 1.0](https://github.com/GPUOpen-Effects/FidelityFX-FSR).

```
Copyright (c) 2021 Advanced Micro Devices, Inc. All rights reserved.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## OpenStreetMap

Map data is © [OpenStreetMap](https://www.openstreetmap.org/copyright)
contributors, made available under the
[Open Database License (ODbL)](https://opendatacommons.org/licenses/odbl/).

Map tiles are proxied from `tile.openstreetmap.org` and their use is subject
to the [OSMF tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
Operators deploying Aerie at scale should configure their own tile source
rather than relying on the OSMF public tile servers for heavy use.

## nunif / iw3

Aerie's optional red/cyan 3D worker runs the `iw3` converter from
[nagadomi/nunif](https://github.com/nagadomi/nunif), pinned at commit
`d23721f1b5f0a4c92c3ee1be013180bf298730c5`. nunif is licensed under the MIT
License, Copyright (C) 2019-2023 nagadomi. The complete upstream license is
included in the container at `/opt/nunif/LICENSE`.

The iw3-specific Video Depth Anything helper is likewise fetched at an exact
commit (`1758a70d841cef480bf1532e5707f0dab2e1401b`) and loaded from the local
container path, never from a mutable GitHub branch at runtime.

The configured `Video-Depth-Anything-Small` checkpoint is published under
Apache-2.0. Aerie deliberately does not select or bundle the base/large
checkpoints that upstream labels CC-BY-NC-4.0. Model files downloaded on first
use remain in the operator's `/data/iw3-cache` volume.

## Fonts

The web app bundles two font families under the SIL Open Font License 1.1:
Commissioner (`web/public/fonts/OFL-Commissioner.txt`) and Inter
(`web/public/fonts/OFL-Inter.txt`).

## Dependency licenses

| Package     | License                                                    |
| ----------- | ---------------------------------------------------------- |
| hls.js      | Apache-2.0                                                  |
| sharp       | Apache-2.0 (bundles libvips, LGPL-3.0, dynamically linked)  |
| leaflet     | BSD-2-Clause                                                |
| typescript  | Apache-2.0                                                  |
| AndroidX (core, work, media, media3), Android app | Apache-2.0            |

Most other runtime dependencies (react, express, better-sqlite3, etc.) are
licensed under the MIT License; some use BSD, ISC, 0BSD, Zlib or Python-2.0.
The lock files name every package; see each package's own repository for its
full license text.
