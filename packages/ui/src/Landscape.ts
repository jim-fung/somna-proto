import type { Html } from "effect/ui/html"

export type LandscapeVariant = "midnight" | "daylight" | "indigo"

/**
 * The horizon above the water, drawn with the palette's `--m*` colour
 * variables so the same shapes serve Midnight, Daylight and Indigo. Birds
 * and the boat belong to the day; the stars come out at night.
 */
export const Landscape = <M>(h: Html.H<M>, variant: LandscapeVariant) =>
  h.svg
    .class("landscape", `landscape-${variant}`)
    .attrs({
      viewBox: "0 -46 320 158",
      preserveAspectRatio: "xMidYMax slice",
      "aria-hidden": "true"
    })
    .children(
      h.path.attrs({ fill: "var(--mSky)", d: "M0 -46h320v158H0z" }),
      h.circle.attrs({ cx: "160", cy: "46", r: "59", fill: "var(--mSun)", opacity: ".08" }),
      h.circle.attrs({ cx: "160", cy: "46", r: "43", fill: "var(--mSun)", opacity: ".12" }),
      h.circle.attrs({ cx: "160", cy: "46", r: "29", fill: "var(--mSun)" }),
      variant === "daylight"
        ? h.path.attrs({
            d: "M64 30q4-1 7 3q2-4 7-5M91 20q4-1 6 2q2-3 6-4M83 36q3 0 5 2q2-3 5-3",
            stroke: "var(--mNear)",
            fill: "none",
            "stroke-width": "1.7",
            "stroke-linecap": "round"
          })
        : h.g.attrs({ transform: "translate(0 3)" }).children(
            h.path.attrs({
              fill: "var(--mStar)",
              d: "M265 20l1.5 4.5L271 26l-4.5 1.6L265 32l-1.6-4.4L259 26l4.4-1.5zM77 12l1 3 3 1-3 1-1 3-1-3-3-1 3-1zM124 34l1 3 3 1-3 1-1 3-1-3-3-1 3-1zM235 7l.8 2 2 .8-2 .7-.8 2-.7-2-2-.7 2-.8z"
            }),
            h.path.attrs({
              fill: "var(--mStar)",
              opacity: ".65",
              d: "M33 25h2v2h-2zm83-13h1v1h-1zm26 9h2v2h-2zm94 9h2v2h-2zM61 41h1.5v1.5H61zm231-26h2v2h-2z"
            })
          ),
      h.path.attrs({
        fill: "var(--mFar)",
        d: "M0 40C49 13 83 63 119 51Q137 47 161 66C207 49 222 31 246 40Q280 51 320 12V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mMid)",
        d: "M0 36C55 32 93 71 158 71C233 73 270 26 320 30V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mNear)",
        d: "M0 48Q24 38 68 61C111 72 135 72 164 74C238 75 260 40 320 36V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mWater)",
        d: "M0 67Q87 76 153 72T320 66V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--surface)",
        d: "M0 73C88 82 96 111 156 111S240 77 320 74V112H0Z"
      }),
      h.path.attrs({
        stroke: "var(--mSun)",
        opacity: ".75",
        "stroke-linecap": "round",
        fill: "none",
        d: "M142 75h34m-39 3h16m6 0h22m-36 3h22m-31 3h38m-27 4h35m-39 4h26m-32 4h17m5 0h16m-28 4h25m-21 4h15"
      }),
      variant !== "midnight"
        ? h.g.attrs({ transform: "translate(20 9) scale(.8)" }).children(
            h.path.attrs({ fill: "var(--mStar)", d: "M238 88h13V59zm16 0h8l-8-18z" }),
            h.path.attrs({ fill: "var(--mNear)", d: "M235 90h30l-5 4h-20z" }),
            h.path.attrs({
              stroke: "var(--mNear)",
              fill: "none",
              "stroke-linecap": "round",
              d: "M241 97h16m-12 3h9"
            })
          )
        : null
    )
