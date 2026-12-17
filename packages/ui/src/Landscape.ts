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
      h.circle.attrs({ cx: "192", cy: "58", r: "58", fill: "var(--mSun)", opacity: ".08" }),
      h.circle.attrs({ cx: "192", cy: "58", r: "44", fill: "var(--mSun)", opacity: ".12" }),
      h.circle.attrs({ cx: "192", cy: "58", r: "31", fill: "var(--mSun)" }),
      variant === "daylight"
        ? h.path.attrs({
            d: "M92 22c3-3 5-3 8 0m8-7c3-3 5-3 8 0m9 11c2.4-2.4 4-2.4 6.4 0",
            stroke: "var(--mNear)",
            fill: "none",
            "stroke-width": "1.7",
            "stroke-linecap": "round"
          })
        : h.g.attrs({ transform: "translate(0 -30)" }).children(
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
        d: "M0 58Q42 35 108 54T199 66Q243 61 289 39T320 25V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mMid)",
        d: "M0 26C55 28 116 74 188 77 236 77 287 43 320 49V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mNear)",
        d: "M0 47Q47 47 78 61C112 76 129 78 164 80H211Q251 75 279 65T320 57V112H0Z"
      }),
      h.path.attrs({
        fill: "var(--mMid)",
        d: "M98 80h172l-32 4 57 3-49 5 31 5-57 15H89l43-8-28-3 43-7-56-4 49-6z"
      }),
      h.path.attrs({
        stroke: "var(--mSun)",
        opacity: ".75",
        "stroke-linecap": "round",
        fill: "none",
        d: "M181 82h23m-30 3h31m-16 3h18m-30 3h23m-31 4h35m-23 4h31m-33 5h17m-18 4h31"
      }),
      variant !== "midnight"
        ? h.g.children(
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
