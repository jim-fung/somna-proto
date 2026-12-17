import type { Technique } from "../../../../packages/domain/src/training.ts"

type Lesson = {
  title: string
  idea: string
  instruction: string
  question: string
  chapter: number | null
}

export const library: Record<Technique, Lesson> = {
  signs: {
    title: "Dream Signs",
    idea: "Build a personal catalogue of clues.",
    instruction: "Pick one moment that made sense inside a dream and seems unusual now. Was it a feeling or thought, an action, the shape of something, or the setting? Picture meeting the same clue again and pausing to wonder where you are.",
    question: "Did you notice a dream sign?",
    chapter: 2
  },
  reality: {
    title: "Reality Testing",
    idea: "Practise noticing how you got here.",
    instruction: "Choose an ordinary cue like walking through a doorway. When it happens and you can pause safely, trace your last few minutes. Read a nearby word twice. Look for continuity and consider whether you could be dreaming.",
    question: "Did you check whether you were dreaming?",
    chapter: 3
  },
  targets: {
    title: "Prospective Memory",
    idea: "Remember an intention when a chosen cue appears.",
    instruction: "Pick a few things you might encounter today. Decide what you want to remember when each appears. At the end of the day, mark which intentions came to mind in time. Leave a cue undecided if it never occurred.",
    question: "Did a planned cue come to mind?",
    chapter: 3
  },
  mild: {
    title: "MILD",
    idea: "Mnemonic induction of lucid dreams",
    instruction: "Recall a scene from a recent dream. Imagine it unfolding again, then picture yourself recognising something unusual and realising you are dreaming. Form the intention to remember this next time and let the scene go when you are ready.",
    question: "Did your rehearsed intention return?",
    chapter: 3
  },
  wbtb: {
    title: "Wake Back to Bed",
    idea: "Reflect on a wakeful interval before returning to sleep.",
    instruction: "If you wake during your sleep period, you can recall a dream and set an intention before you settle again. Record when you actually woke. A planned time is just a reference. Set or change any alarm yourself in your phone’s Clock.",
    question: "Did you return to sleep after practising while awake?",
    chapter: null
  },
  wild: {
    title: "WILD",
    idea: "Wake-initiated lucid dreaming",
    instruction: "As you settle, rest your attention lightly on a sensation or passing image. Notice the point where a scene begins to develop. There is no need to force it. Let the exercise end if it keeps you awake.",
    question: "Did you notice a transition into the dream?",
    chapter: 4
  },
  stabilize: {
    title: "Dream Stabilisation",
    idea: "Observe how a lucid scene changes.",
    instruction: "Recall a moment of recognising a dream. Imagine slowing down to notice one texture or sound in the scene. When you wake, write down what held your attention and whether the scene changed or faded.",
    question: "Did you try to steady a lucid dream?",
    chapter: 6
  }
}

export const signs = ["Inner Awareness", "Action", "Form", "Context"] as const
export const book = "Stephen LaBerge and Howard Rheingold, Exploring the World of Lucid Dreaming, Ballantine Books, 1991. ISBN 9780345374103."
export const chapters = "https://www.lucidity.com/EWLD-contents.html"
export const edition = "https://www.penguinrandomhouse.com/books/96900/exploring-the-world-of-lucid-dreaming-by-stephen-laberge-phd-and-howard-rheingold/"
export const wbtbStudy = "https://doi.org/10.3389/fpsyg.2020.01383"
