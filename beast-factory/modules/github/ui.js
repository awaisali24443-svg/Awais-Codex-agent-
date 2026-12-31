// GitHub integration UI: Settings > GitHub section (githubConfigured
// boolean only) + project-panel "Push to GitHub" button (deploy-approval
// gated, dry-run preview when not configured). Live controller: public/app-js/main.js.
export const UI = { module: "github", settingsSection: "githubState", pushButton: "data-github-push", controller: "public/app-js/main.js" };
