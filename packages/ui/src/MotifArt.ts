import type { Html } from "effect/ui/html"
import type { IconNode } from "lucide"
import { Icon } from "./Icon.ts"
import type { LandscapeVariant } from "./Landscape.ts"

export type ExploreBannerKind = "reflection" | "lens" | "library"

/**
 * A wide banner over one of the explore sections on a dream's page, in the
 * design mock's drawing: the reflection shore, the lens crossing or the
 * library hills. Drawn with the palette's `--m*` colour variables so the same
 * shapes serve Midnight, Daylight and Indigo. The stars come out at night;
 * the birds belong to the day.
 */
export const ExploreBanner = <M>(h: Html.H<M>, kind: ExploreBannerKind, theme: LandscapeVariant) =>
  h.svg
    .class("motif-art", `motif-art-${theme}`)
    .attrs({
      viewBox: "0 0 352 96",
      "aria-hidden": "true"
    })
    .children(
      theme === "daylight" ? null : stars(h),
      kind === "reflection"
        ? [
            sun(h, 174, 38, 21),
            h.path.attrs({ fill: "var(--mFar)", d: "M0 31Q39 29 85 47T170 60Q220 29 281 50T352 34V72H0Z" }),
            h.path.attrs({ fill: "var(--mMid)", d: "M0 32Q115 76 192 61T352 21V72H0Z" }),
            h.path.attrs({ fill: "var(--mNear)", d: "M0 40Q47 67 147 64L0 75ZM352 39Q306 64 193 64L352 75Z" }),
            h.path.attrs({ fill: "var(--mWater)", d: "M0 66H352Q234 103 104 89Z" }),
            h.g.attrs({ fill: "none", stroke: "var(--mSun)", opacity: ".85" }).children(
              h.ellipse.attrs({ cx: "176", cy: "74", rx: "22", ry: "3" }),
              h.ellipse.attrs({ cx: "176", cy: "74", rx: "44", ry: "6" }),
              h.ellipse.attrs({ cx: "176", cy: "74", rx: "69", ry: "9" })
            ),
            theme === "daylight" ? birds(h, 94, 16, 1) : null
          ]
        : kind === "lens"
          ? [
              sun(h, 206, 35, 22),
              h.path.attrs({ fill: "var(--mFar)", d: "M0 31Q40 18 105 48T252 42Q301 24 352 31V61H0Z" }),
              h.path.attrs({ fill: "var(--mMid)", d: "M0 26Q71 57 180 56T352 22V67H0Z" }),
              h.path.attrs({ fill: "var(--mNear)", d: "M0 45Q45 57 94 58T0 75ZM352 43Q319 56 226 60L352 75Z" }),
              h.path.attrs({ fill: "var(--mWater)", d: "M0 63H352Q214 114 0 63Z" }),
              h.path.attrs({ fill: "var(--ink)", d: "M113 55Q145 72 176 55L165 63H124Z" }),
              h.path.attrs({ fill: "var(--mMid)", d: "M113 75Q145 61 176 75L165 67H124Z" }),
              h.path.attrs({ fill: "var(--ink)", d: "M145 48l-8 6 15 3-4-10Z" }),
              h.circle.attrs({ cx: "145", cy: "43", r: "4", fill: "var(--ink)" }),
              h.path.attrs({
                fill: "none",
                stroke: "var(--mSun)",
                "stroke-width": "1.6",
                d: "M115 73l41-24m5 21h41m-15 6h28m-51 8h42"
              })
            ]
          : [
              sun(h, 244, 36, 23),
              h.path.attrs({ fill: "var(--mFar)", d: "M0 13Q23 3 68 19T147 53Q210 27 245 48T352 30V72H0Z" }),
              h.path.attrs({ fill: "var(--mMid)", d: "M0 21Q56 5 96 40T217 55Q295 26 352 31V74H0Z" }),
              h.path.attrs({ fill: "var(--mNear)", d: "M0 37Q64 65 111 62T224 64Q293 66 352 40V73H0Z" }),
              h.path.attrs({ fill: "var(--mWater)", d: "M0 70H352Q191 112 0 70Z" }),
              boat(h, "translate(183 66) scale(1.38)"),
              h.path.attrs({
                fill: "none",
                stroke: "var(--mSun)",
                "stroke-width": "1.35",
                d: "M138 78h57m-23 4h54m3-8h27m-55 6h26"
              }),
              theme === "daylight" ? birds(h, 104, 15, 1.1) : null
            ]
    )

/** A square scene for a story's image, drawn on the app's surface. */
export const MotifThumb = <M>(h: Html.H<M>, motif: string) =>
  h.svg
    .class("motif-thumb")
    .attrs({
      viewBox: "0 0 100 100",
      "aria-hidden": "true"
    })
    .children(
      h.path.attrs({ fill: "var(--surface)", d: "M0 0h100v100H0z" }),
      motif === "birds" ? sun(h, 24, 43, 21) : sun(h, 61, motif === "boat" ? 32 : 43, 21),
      motif === "birds" ? mountain(h) : coast(h),
      h.path.attrs({ fill: "var(--mWater)", d: "M0 71H100V100H0Z" }),
      h.path.attrs({
        fill: "none",
        stroke: "var(--mSun)",
        "stroke-width": "1.6",
        d: "M3 79h27m18 9h42m-67 4h35M61 75h26"
      }),
      motif === "boat"
        ? boat(h, "translate(45 74)")
        : motif === "birds"
          ? birds(h, 47, 10, 1.15)
          : motif === "shore"
            ? [
                h.path.attrs({ fill: "var(--mNear)", d: "M5 77Q46 58 99 76Z" }),
                h.path.attrs({
                  fill: "none",
                  stroke: "var(--ink)",
                  "stroke-width": "3",
                  d: "M20 53q5-14 3-26m-16 8q18-17 33 0-15-6-17-6-13 3-16 6"
                })
              ]
            : motif === "water"
              ? [
                  h.path.attrs({ fill: "var(--mWater)", d: "M0 61Q25 57 50 61T100 60V74H0Z" }),
                  h.path.attrs({
                    fill: "none",
                    stroke: "var(--mSun)",
                    "stroke-width": "1.6",
                    d: "M12 66h26m26 2h30m-72 5h22"
                  })
                ]
              : motif === "flying"
                ? birds(h, 38, 5, 1.5)
                : motif === "fire"
                  ? flame(h)
                  : null
    )

/** A line icon per image, in the mock's drawing. */
export const MotifGlyphs: Readonly<Record<string, IconNode>> = {
  boat: [["path", { d: "M12 2v12H4ZM15 7l4 7h-4ZM2 17h20l-3 4H5Z" }]],
  shore: [["path", { d: "M4 15Q6 8 12 7q5 1 8 8M2 18q3-2 10 0t10 0M5 4l3 2 3-2" }]],
  birds: [["path", { d: "M2 10q5-1 8 4 3-7 9-7M12 17q4-1 5 2 2-4 5-4" }]],
  water: [["path", { d: "M2 8q3-2 10 0t10 0M2 13q3-2 10 0t10 0M2 18q3-2 10 0t10 0" }]],
  flying: [["path", { d: "M2 6q5 8 10 8t10-8M12 14v5" }]],
  fire: [["path", { d: "M12 3q6 5 6 10 0 6-6 6t-6-6q0-5 6-10M12 11q3 3 3 5t-3 2-3-2q0-2 3-5" }]]
}

/** The image's line icon, or null when the image has none. */
export const MotifGlyph = <M>(h: Html.H<M>, motif: string) =>
  Object.hasOwn(MotifGlyphs, motif) ? Icon(h, MotifGlyphs[motif]) : null

// The mock's drawing helpers, over the palette's variables.

const sun = <M>(h: Html.H<M>, x: number, y: number, r: number) =>
  h.g.attrs({ fill: "var(--mSun)" }).children(
    h.circle.attrs({ cx: `${x}`, cy: `${y}`, r: `${r * 1.65}`, opacity: ".085" }),
    h.circle.attrs({ cx: `${x}`, cy: `${y}`, r: `${r * 1.3}`, opacity: ".14" }),
    h.circle.attrs({ cx: `${x}`, cy: `${y}`, r: `${r}` })
  )

const birds = <M>(h: Html.H<M>, x: number, y: number, scale: number) =>
  h.path.attrs({
    d: "M0 4q6-1 9 3 3-6 10-7m1 12q5-1 8 2 3-5 8-5",
    transform: `translate(${x} ${y}) scale(${scale})`,
    stroke: "var(--ink)",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    fill: "none"
  })

// The mock's 24 stars, scattered on its fixed grid: every fourth one larger.
const stars = <M>(h: Html.H<M>) =>
  h.g.attrs({ fill: "var(--mSun)" }).children(
    Array.from({ length: 24 }, (_, i) =>
      h.circle.attrs({
        cx: `${(i * 53 + 7) % 351}`,
        cy: `${8 + (i * i * 17) % 47}`,
        r: i % 4 === 0 ? "1.15" : ".6",
        opacity: ".7"
      })
    )
  )

const boat = <M>(h: Html.H<M>, transform: string) =>
  h.g.attrs({ transform }).children(
    h.path.attrs({ fill: "var(--ink)", d: "M-19 0H19L13 5H-11Z" }),
    h.path.attrs({ fill: "var(--surface)", d: "M2-27V-2H-15ZM5-18L14-2H5Z" })
  )

const mountain = <M>(h: Html.H<M>) => [
  h.path.attrs({ fill: "var(--mMid)", d: "M-8 65 21 38 32 43 57 21 86 55 107 49V84H-8Z" }),
  h.path.attrs({ fill: "var(--mNear)", d: "M0 62 30 48 73 66 101 46V91H0Z" })
]

const coast = <M>(h: Html.H<M>) => [
  h.path.attrs({ fill: "var(--mMid)", d: "M0 62Q9 38 40 56T106 29V87H0Z" }),
  h.path.attrs({ fill: "var(--mNear)", d: "M0 35Q20 61 46 63T100 51V91H0Z" })
]

const flame = <M>(h: Html.H<M>) => [
  h.circle.attrs({ cx: "28", cy: "59", r: "15", opacity: ".085", fill: "var(--mSun)" }),
  h.circle.attrs({ cx: "28", cy: "59", r: "10", opacity: ".14", fill: "var(--mSun)" }),
  h.path.attrs({ fill: "var(--mSun)", d: "M28 46q9 8 9 15t-9 6-9-6q0-7 9-15Z" }),
  h.path.attrs({ fill: "var(--surface)", d: "M28 57q4 4 4 6t-4 3-4-3q0-2 4-6Z" })
]
