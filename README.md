# BookSlot

BookSlot is an early product vision for scheduling, meetings and collaboration. This repository contains a static, responsive landing page with local-only booking and meeting previews. It does not create accounts, send invitations, access a camera or microphone, or connect to third-party services.

## Local development

Requirements: Node.js 22.12 or newer and npm.

```sh
npm ci
npm run dev
```

The development server prints a local URL. Use the language selector to preview English, French and Arabic (including right-to-left layout); use the theme button to switch between light and dark. Both preferences are stored locally in the current browser.

## Quality checks

```sh
npm run lint
npm run build
npm run preview
```

`npm run build` runs the TypeScript project checks and creates the static site in `dist/`. `npm run preview` serves that output locally.

## GitHub Pages deployment

The workflow in `.github/workflows/deploy.yml` builds and deploys `dist/` to GitHub Pages when changes are pushed to `main` or when manually started. In repository settings, enable Pages with **GitHub Actions** as the build and deployment source. The build output includes `CNAME` for `bookslot.me`; configure the domain's DNS separately when ready. This project does not change DNS or mail settings.

## Future architecture

The initial website is deliberately static. See [docs/future-architecture.md](docs/future-architecture.md) for a separate, non-implemented outline of possible backend services and integrations.
