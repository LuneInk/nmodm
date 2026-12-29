/** @type {import('tailwindcss').Config} */
module.exports = {
  content: [
    "src/renderer/index.html",
    "src/renderer/src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        // 柔和石板灰暗色层级
        'base': '#252a34',
        'mantle': '#1e222b',
        'surface': '#2e3440',
        'elevated': '#373e4c',
        'overlay': '#434b5c',
        // 旧页面的语义别名
        'surface0': '#353c4a',
        'surface1': '#454e5f',
        'surface2': '#5c667a',
        'overlay0': '#8e98ad',
        'overlay1': '#aab3c5',
        'overlay2': '#c1c8d6',
        'text': '#f4f6fa',
        'subtext0': '#d2d8e4',
        'subtext1': '#aab3c5',
        'blue': '#ecc984',
        'lavender': '#f7dba0',
        'sapphire': '#74c7ec',
        'sky': '#89dceb',
        'teal': '#94e2d5',
        'green': '#8be0a6',
        'yellow': '#ffc97d',
        'peach': '#fab387',
        'maroon': '#eba0ac',
        'red': '#ffa09a',
        'mauve': '#cba6f7',
        'pink': '#f5c2e7',
        'flamingo': '#f2cdcd',
        'rosewater': '#f5e0dc',
      },
      fontFamily: {
        sans: ['Segoe UI', 'Microsoft YaHei UI', 'Microsoft YaHei', 'sans-serif'],
        mono: ['JetBrains Mono', 'Consolas', 'monospace'],
      },
      borderRadius: {
        'xl': '7px',
        '2xl': '10px',
      },
      boxShadow: {
        'sm': '0 1px 2px rgba(0, 0, 0, 0.3)',
        'md': '0 4px 12px rgba(0, 0, 0, 0.35), 0 1px 3px rgba(0, 0, 0, 0.2)',
        'lg': '0 12px 32px rgba(0, 0, 0, 0.45), 0 4px 8px rgba(0, 0, 0, 0.25)',
        'glow': '0 0 0 1px rgba(255,255,255,0.06), 0 8px 24px rgba(232, 195, 129, 0.12)',
      },
      transitionDuration: { DEFAULT: 'var(--motion-normal)' },
      transitionTimingFunction: {
        DEFAULT: 'var(--ease-standard)',
        'spring': 'cubic-bezier(0.34, 1.56, 0.64, 1)',
        'standard': 'cubic-bezier(0.2, 0, 0, 1)',
        'decelerate': 'cubic-bezier(0, 0, 0.2, 1)',
      },
    },
  },
  plugins: [],
}
