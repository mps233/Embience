/** @type {import('tailwindcss').Config} */
export default {
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        // ---- 应用色板（唯一来源见 src/index.css 的 :root）----
        // 全部走 rgb(<分量> / <alpha-value>)，bg-app-*/95 这类透明度修饰符才生效
        // 应用底色 / Hero 渐变的收尾色
        'app-bg': "rgb(var(--app-bg-rgb) / <alpha-value>)",
        // 浮层表面
        'app-surface': "rgb(var(--app-surface-rgb) / <alpha-value>)",
        'app-surface-strong': "rgb(var(--app-surface-strong-rgb) / <alpha-value>)",
        'app-elevated': "rgb(var(--app-elevated-rgb) / <alpha-value>)",
        // 毛玻璃浮层底色（值本身已含透明度）
        'app-panel': "var(--app-panel)",
        'app-menu': "var(--app-menu)",
        'app-overlay': "var(--app-overlay)",
        // 接入页底色
        'app-setup': "var(--app-setup)",
        // 主题色：支持 bg-theme / text-theme / ring-theme/40 / hover:text-theme
        theme: "rgb(var(--theme-color-rgb) / <alpha-value>)",
        // 毛玻璃风格彩虹色
        'glass-pink': '#f8c8dc',
        'glass-yellow': '#fff4aa',
        'glass-green': '#d8f9d0',
        'glass-blue': '#cad7ff',
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      backdropBlur: {
        'xs': '4px',
        'sm': '8px',
        'md': '12px',
        'lg': '16px',
        'xl': '20px',
        '2xl': '24px',
        '3xl': '32px',
      },
      boxShadow: {
        'glass': '0 8px 32px rgba(0, 0, 0, 0.1)',
        'glass-lg': '0 12px 48px rgba(0, 0, 0, 0.15)',
        'glass-xl': '0 16px 64px rgba(0, 0, 0, 0.2)',
        'glow': '0 0 20px rgba(255, 255, 255, 0.25)',
        'glow-rainbow': '0 0 30px rgba(248, 200, 220, 0.3)',
      },
      backgroundImage: {
        'rainbow-gradient': 'linear-gradient(135deg, #f8c8dc 0%, #fff4aa 33%, #d8f9d0 66%, #cad7ff 100%)',
        'glass-shine': 'linear-gradient(135deg, rgba(255, 255, 255, 0.3) 0%, rgba(255, 255, 255, 0.1) 50%, rgba(255, 255, 255, 0.05) 100%)',
        // 接入页的整套背景（顶部柔光 + 竖向渐变），集中在此便于统一调整
        'setup-backdrop':
          'radial-gradient(circle at top, rgba(255, 255, 255, 0.11), transparent 24%), linear-gradient(180deg, #10131a 0%, #0b0d12 48%, #090b10 100%)',
      },
      scale: {
        '102': '1.02',
      },
    },
  },
  plugins: [],
}
