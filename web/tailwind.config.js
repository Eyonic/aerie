/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        // Aerie design tokens, "Attic vase": black glaze, fired clay and bone.
        // Text on clay (brand-400 to brand-600) is always ink-950, never white.
        ink: {
          950: '#13100E', // page
          900: '#181411',
          850: '#1D1815', // panels
          800: '#241D19',
          700: '#2A221D', // hover, empty artwork
          600: '#3B3029', // dividers
          500: '#54463C',
        },
        brand: {
          50: '#FCF1EA', 100: '#F9E0D2', 200: '#F4C6AD', 300: '#F0AC88',
          400: '#EC8E60', 500: '#DE7A4A', 600: '#DE7A4A', 700: '#C96838',
          800: '#8E4B2D', 900: '#5A3120',
        },
        // White is bone, so text-white, bg-white/10 and the like turn warm everywhere.
        // `paper` is real white, for documents and QR codes.
        white: '#F3EADB',
        paper: '#FFFFFF',
        // Outline of a control that has to be seen: 4:1 on a panel.
        edge: '#8A7565',
        // Text greys: 200 to 600 all reach 4.5:1 on page, panel and hover.
        slate: {
          50: '#FBF7F0', 100: '#F3EADB', 200: '#E4D9C9', 300: '#D9CCBC', 400: '#B8A898',
          500: '#A3927F', 600: '#998774', 700: '#54463C', 800: '#2A221D', 900: '#1D1815',
        },
        accent: {
          green: '#A9C77A', amber: '#F2CF5B', red: '#FF7A9A',
          pink: '#EC8E60', cyan: '#8FC1B5', purple: '#EC8E60',
        },
      },
      borderColor: {
        // Bone at 6 to 10% would all but vanish on the warm black. Lift the faint
        // steps to the divider tone (#3B3029) and leave the strong ones alone.
        white: ({ opacityValue }) => opacityValue === undefined || Number.isNaN(Number(opacityValue))
          ? '#F3EADB' : `rgb(243 234 219 / ${+Math.min(1, 0.09 + 0.91 * Number(opacityValue)).toFixed(3)})`,
      },
      fontFamily: {
        sans: ['Inter', 'SF Pro Display', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'Roboto', 'sans-serif'],
        title: [['Commissioner', 'Inter', 'Segoe UI', 'Roboto', 'sans-serif'], { fontFeatureSettings: 'normal', fontVariationSettings: '"FLAR" 50, "VOLM" 50' }],
        // The heavier, flared cut: greeting and app name only.
        display: [['Commissioner', 'Inter', 'Segoe UI', 'Roboto', 'sans-serif'], { fontFeatureSettings: 'normal', fontVariationSettings: '"FLAR" 100, "VOLM" 100' }],
      },
      // Chips 4 px, controls and artwork 6 px, panels 8 px.
      borderRadius: { sm: '2px', DEFAULT: '4px', md: '4px', lg: '6px', xl: '6px', '2xl': '8px', '3xl': '8px' },
      boxShadow: {
        // Surfaces are flat; only what floats above the page casts a shadow.
        glow: 'none',
        card: 'none',
        float: '0 20px 60px -15px rgba(0,0,0,0.8)',
      },
      backdropBlur: { xs: '2px' },
      keyframes: {
        'fade-in': { '0%': { opacity: '0', transform: 'translateY(6px)' }, '100%': { opacity: '1', transform: 'translateY(0)' } },
        'opacity-in': { '0%': { opacity: '0' }, '100%': { opacity: '1' } },
        'scale-in': { '0%': { opacity: '0', transform: 'scale(0.96)' }, '100%': { opacity: '1', transform: 'scale(1)' } },
        shimmer: { '100%': { transform: 'translateX(100%)' } },
      },
      animation: {
        'fade-in': 'fade-in 0.3s ease-out',
        'opacity-in': 'opacity-in 0.16s ease-out',
        'scale-in': 'scale-in 0.2s ease-out',
        shimmer: 'shimmer 1.5s infinite',
      },
    },
  },
  plugins: [],
};
