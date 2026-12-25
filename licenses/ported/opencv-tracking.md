# OpenCV image-processing and tracking algorithms in jasper-track

- **Upstream:** https://github.com/opencv/opencv (tag `4.12.0`)
- **Licence:** Apache-2.0 AND BSD-3-Clause
- **Copyright:** Copyright (C) 2000-2008, Intel Corporation, all rights reserved. Copyright (C) 2009, Willow Garage Inc., all rights reserved. Copyright (C) 2013, OpenCV Foundation, all rights reserved. Copyright (C) 2014-2015, Itseez Inc., all rights reserved. Copyright (c) 2007, Miroslav Balda
- **Ported by:** x100 tracking, 2026-12-24

| Upstream path | Our path | What |
|---|---|---|
| `modules/video/src/lkpyramid.cpp` | `native/track/src/lk.rs` | `calcOpticalFlowPyrLK`: Scharr derivatives, 14-bit window interpolation, the iterations and their stopping rules |
| `modules/imgproc/src/featureselect.cpp`, `modules/imgproc/src/corner.cpp` | `native/track/src/corners.rs` | `goodFeaturesToTrack` with the minimum eigenvalue: Sobel, box sums, local maxima, minimum distance grid |
| `modules/imgproc/src/drawing.cpp` | `native/track/src/corners.rs`, `native/track/src/geometry.rs` | Filled circles and polygons of the feature masks, pixel for pixel |
| `modules/imgproc/src/pyramids.cpp` | `native/track/src/image.rs` | `pyrDown` of 8-bit images |
| `modules/imgproc/src/imgwarp.cpp` | `native/track/src/planar.rs` | `warpPerspective`, bilinear with a replicated border |
| `modules/imgproc/src/templmatch.cpp` | `native/track/src/point.rs` | `matchTemplate` TM_CCOEFF_NORMED |
| `modules/calib3d/src/fundam.cpp`, `modules/calib3d/src/ptsetreg.cpp`, `modules/calib3d/src/precomp.hpp`, `modules/calib3d/src/levmarq.cpp`, `modules/core/src/lapack.cpp` | `native/track/src/homography.rs` | `findHomography` with RANSAC: random sequence, sample test, normalised DLT, Jacobi eigenvectors, Levenberg–Marquardt refinement |

Notes: rewritten in Rust for the one configuration the trackers use, with the same arithmetic wherever it decides a
result. The derivatives of Lucas–Kanade are computed per window, its sums and those of `matchTemplate` are exact integers
(OpenCV rounds the first to single precision and gets the second from a Fourier transform). OpenCV is Apache-2.0; these
files still carry their older BSD header.
