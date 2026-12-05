/** @type {import('tailwindcss').Config} */
import aspectRatio from '@tailwindcss/aspect-ratio';
export default {
  content: ["./index.html", "./src/**/*.{js,ts,jsx,tsx}"],
  theme: {
    extend: {
      fontFamily: {
        'grotesque': ['Bricolage Grotesque', 'sans-serif'],
        'glancyr': ['glancyr', 'sans-serif'],
      },
      aspectRatio: {
        '1': '1',
        "w-16": 16,
        "h-9": 9,
      },
      screens: {
        "xs": "420px",
      },
      // Funnel design tokens (Figma: "Booking Funnel – v1").
      // Additive only — existing utilities elsewhere are unaffected.
      colors: {
        lane: {
          cream: "#FFFDEB", // page background
          ink: "#141414", // text, borders, dark buttons
          road: "#1A1A1A", // header road strip
          track: "#2B2B2B", // progress road
          slate: "#3C4856", // secondary headings / body
          grey: "#6B6F76", // meta text
          warm: "#8E8B78", // placeholders
          inset: "#F7F6ED", // input wells
          green: "#00CE84", // primary action
          lime: "#D9FF7A", // benefit / highlight
          palelime: "#ECFFBD", // inset panels
          lavender: "#D1B3FF", // licence / funding accents
          cyan: "#6BECFF", // duration / info
          yellow: "#FFC229", // rating / trust
          magenta: "#FF99F5", // module tags
          hairline: "#E3E0CC", // soft dividers
        },
      },
      boxShadow: {
        // Hard, zero-blur "sticker" shadows from the design.
        "sticker-sm": "2px 3px 0 #141414",
        sticker: "3px 4px 0 #141414",
        "sticker-lg": "4px 5px 0 #141414",
        "sticker-stat": "5px 5px 0 #141414",
        "sticker-soft": "0 10px 14px rgba(0,0,0,0.10)", // home location card
      },
      keyframes: {
        "banner-marquee": {
          "0%": { transform: "translateX(0%)" },
          "100%": { transform: "translateX(-50%)" },
        },
        "price-reveal": {
          "0%": { opacity: "0", filter: "blur(6px)", transform: "translateY(4px)" },
          "100%": { opacity: "1", filter: "blur(0)", transform: "translateY(0)" },
        },
        "toast-in": {
          "0%": { opacity: "0", transform: "translateY(12px)" },
          "100%": { opacity: "1", transform: "translateY(0)" },
        },
      },
      animation: {
        "banner-marquee": "banner-marquee 14s linear infinite",
        "price-reveal": "price-reveal 420ms ease-out both",
        "toast-in": "toast-in 240ms ease-out both",
      },
    },
  },
  plugins: [aspectRatio],
};