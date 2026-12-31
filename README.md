# bandrigs.com

## Publishing

Start new site work from `production`. Run `node build.mjs` and commit the source, generated pages and new assets together. Push or merge approved site changes into `production` to publish. Other branches can be used for drafts. If you add a new top-level public file or folder, include it in the staging list in [the workflow](.github/workflows/publish.yml).

[Publish BandRigs](https://github.com/bandrigs/bandrigs-site/actions/workflows/publish.yml?query=branch%3Aproduction) builds the full site and uploads it to the existing Cloudflare Pages project `bandrigs`. Cloudflare calls its live deployment target `main`. GitHub uses `production` for releases. Check the run for the commit and confirm the result at [bandrigs.com](https://bandrigs.com/).

The GitHub environment `production` restricts the `CLOUDFLARE_API_TOKEN` secret to this branch. Keep Cloudflare settings, service credentials and customer records outside Git. A direct upload to Cloudflare bypasses this workflow and changes there do not flow back to GitHub. To undo a release, revert the corresponding change on `production`.

Static site. Edit `data.js` (packages, prices, gear) or `build.mjs` (page content), then run `node build.mjs` to regenerate every page's HTML, `sitemap.xml` and `robots.txt`. `app.js` adds the rig finder and sends the /plan/ form to Zoho CRM. Design rules: `DESIGN.md`.
