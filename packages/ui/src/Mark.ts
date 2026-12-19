import type { Html } from "effect/ui/html"

/**
 * Reflection: the Somna mark. A crescent with a glint over water. It takes
 * the text colour; `--glint` colours the star.
 */
export const Reflection = <M>(
  h: Html.H<M>,
  options?: {
    readonly label?: string | undefined
    readonly class?: string | undefined
  }
) =>
  h.svg
    .class("mark", options?.class)
    .attrs({
      viewBox: "0 0 100 100",
      "aria-hidden": options?.label === undefined ? "true" : undefined,
      role: options?.label === undefined ? undefined : "img"
    })
    .attr("aria-label", options?.label)
    .children(
      h.path.attrs({
        d: "M50 6A31.5 31.5 0 1 0 79 44A27.4 27.4 0 0 1 50 6Z",
        fill: "currentColor"
      }),
      h.path.attrs({
        d: "M69 7C71 18 74 21 85 23 74 25 71 28 69 39 67 28 64 25 53 23 64 21 67 18 69 7Z",
        fill: "var(--glint, currentColor)"
      }),
      h.path.attrs({
        d: "M9 73C22 79 36 80 50 76S76 69 91 74M28 89Q39 92 51 88T74 86",
        stroke: "currentColor",
        fill: "none",
        "stroke-width": "5.6",
        "stroke-linecap": "round"
      })
    )
