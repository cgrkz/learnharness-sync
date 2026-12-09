#!/usr/bin/env python3
# Usage: python3 scripts/make-launcher-icon.py android/app/src/main/res 51
"""Bake the LearnHarness mark (components/lh-mark.tsx) into Android vector
drawables for an adaptive launcher icon: transform every path point through
the SVG's nested matrices, then place the 806-unit box in the 108dp canvas."""
import math, re, sys, pathlib

def mat(a, b, c, d, e, f): return (a, b, c, d, e, f)
def mul(m, n):  # m·n (apply n first)
    a1, b1, c1, d1, e1, f1 = m; a2, b2, c2, d2, e2, f2 = n
    return (a1*a2 + c1*b2, b1*a2 + d1*b2, a1*c2 + c1*d2, b1*c2 + d1*d2, a1*e2 + c1*f2 + e1, b1*e2 + d1*f2 + f1)
def ap(m, x, y): a, b, c, d, e, f = m; return (a*x + c*y + e, b*x + d*y + f)

T = mul(mul(mat(1,0,0,1,-109.002299,-109.002299), mat(0.939904,0,0,0.939904,30.769428,30.766742)), mat(-0.232199,0,0,0.232199,1384.403797,-416.791824))
GRAY = mul(T, mat(0.573992,-2.142166,2.142166,0.573992,-5516.07298,4432.117471))
RING = mul(T, mat(1.261034,0,0,1.261034,1170.373407,-2014.261188))
DOT = mul(T, mat(1.261034,0,0,1.261034,3139.627182,-45.007413))

gray_d = "M1234.728,3305.937C871.642,3324.965 587,3624.915 587,3988.5C587,4365.734 893.266,4672 1270.5,4672C1647.734,4672 1954,4365.734 1954,3988.5C1954,3880.637 1928.472,3774.304 1879.503,3678.197L1794.243,3721.64C1836.356,3804.292 1858.31,3895.737 1858.31,3988.5C1858.31,4312.921 1594.921,4576.31 1270.5,4576.31C946.079,4576.31 682.69,4312.921 682.69,3988.5C682.69,3675.817 927.482,3417.86 1239.736,3401.496L1234.728,3305.937Z"
ring_d = "M1270.5,3305C893.266,3305 587,3611.266 587,3988.5C587,4365.734 893.266,4672 1270.5,4672C1647.734,4672 1954,4365.734 1954,3988.5C1954,3611.266 1647.734,3305 1270.5,3305ZM1270.5,3471.537C1555.819,3471.537 1787.463,3703.181 1787.463,3988.5C1787.463,4273.819 1555.819,4505.463 1270.5,4505.463C985.181,4505.463 753.537,4273.819 753.537,3988.5C753.537,3703.181 985.181,3471.537 1270.5,3471.537Z"

# The 806 box → 108dp canvas: SIZE dp wide, centred.
SIZE = float(sys.argv[2]) if len(sys.argv) > 2 else 60.0
K = SIZE / 806.0
OFF = (108.0 - SIZE) / 2.0
def place(x, y): return (OFF + x*K, OFF + y*K)

pts_all = []
def transform_path(d, m):
    out = []
    for cmd, args in re.findall(r"([MCLZ])([^MCLZ]*)", d):
        nums = [float(v) for v in re.findall(r"-?\d+(?:\.\d+)?", args)]
        coords = []
        for i in range(0, len(nums), 2):
            x, y = place(*ap(m, nums[i], nums[i+1])); pts_all.append((x, y))
            coords.append(f"{x:.3f},{y:.3f}")
        out.append(cmd + " ".join(coords))
    return "".join(out)

gray = transform_path(gray_d, GRAY)
ring = transform_path(ring_d, RING)
cx, cy = place(*ap(DOT, 1270.5, 3988.5)); r = 683.5 * math.hypot(DOT[0], DOT[1]) * K
dot = f"M{cx-r:.3f},{cy:.3f}A{r:.3f},{r:.3f} 0 1,0 {cx+r:.3f},{cy:.3f}A{r:.3f},{r:.3f} 0 1,0 {cx-r:.3f},{cy:.3f}Z"
pts_all += [(cx-r, cy), (cx+r, cy), (cx, cy-r), (cx, cy+r)]
far = max(math.hypot(x-54, y-54) for x, y in pts_all)
far = max(far, math.hypot(cx-54, cy-54) + r)
print(f"farthest point from centre: {far:.1f}dp (safe zone radius 33dp)", file=sys.stderr)

def vector(colors):
    g, w = colors
    return f'''<?xml version="1.0" encoding="utf-8"?>
<!-- Generated from components/lh-mark.tsx by scripts/make-launcher-icon.py: the LearnHarness mark in the adaptive icon's 108dp canvas. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="108dp"
    android:height="108dp"
    android:viewportWidth="108"
    android:viewportHeight="108">
    <path android:fillColor="{g}" android:pathData="{gray}" />
    <path android:fillColor="{w}" android:fillType="evenOdd" android:pathData="{ring}" />
    <path android:fillColor="{w}" android:pathData="{dot}" />
</vector>
'''
res = pathlib.Path(sys.argv[1])
(res / "drawable").mkdir(parents=True, exist_ok=True)
(res / "drawable/ic_launcher_foreground.xml").write_text(vector(("#FF949494", "#FFEDEDED")))
(res / "drawable/ic_launcher_monochrome.xml").write_text(vector(("#99FFFFFF", "#FFFFFFFF")))
