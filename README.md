# cPanel Auto Deploy

Puts a frontend and a Laravel or PHP backend on normal cPanel hosting, from your browser. It reads your code, writes a GitHub Actions pipeline for each project, pushes the code, and shows the progress until both links are live.

**Open the app: https://nethmavilhandesilva.github.io/cpanel-auto-deploy/**

## Two versions

When the page opens, choose one:

- **Version 1: Deploy my project** (the default). Choose the frontend and backend folders and deploy them.
- **Version 2: Copy my project for a new shop.** Use it to set up the same system for another shop:
  1. Choose the frontend and backend folders of the system you have.
  2. Write names for the two copies and choose where they go. Both folders are copied there. `node_modules`, `vendor`, `.git` and the old pipelines are not copied. The original folders are not changed.
  3. Add a photo of the new shop's bill. The shop name, address and phone numbers are read from it in the browser (the photo is not uploaded). The old name, address and numbers are found in the code. Check both, correct what was read wrong, and they are changed in every file of the copies.
  4. Then it goes on like version 1, with two new GitHub repositories for the new shop.

In both versions, after the push the folders on your computer get the new pipeline too, and the old pipeline files are deleted from them. The last page shows a few git commands to run once in each folder. They connect the folder to its new repository. After that, a normal `git push` deploys with the new pipeline.

Version 2, and changing the folders on your computer, need Chrome or Edge.

## What you need

1. Your frontend folder and your backend folder on your computer.
2. Two new GitHub repositories (private ones are fine), and a GitHub token. The app has a link that makes the token with the right permissions (`repo` and `workflow`).
3. From cPanel: an FTP account, and a MySQL database with a user that has All Privileges.

Use Chrome or Edge on a computer.

## What it can deploy

| Frontend | Backend |
| --- | --- |
| Vite (React, Vue, Svelte), Create React App, Vue CLI, Angular, Nuxt (static), Next.js with `output: 'export'`, plain HTML | Laravel, plain PHP |

Backends that need Node.js, Python or Java are not supported.

## What happens when you press Deploy

1. The FTP and database details are saved as encrypted secrets in your repositories.
2. The code is pushed to `main`. `.env` files, keys, database dumps, `node_modules` and `vendor` are left out. Old CI/CD pipelines in the folder or the repository are removed and replaced by the new one.
3. The pipeline builds the project, uploads one zip file by FTP and unpacks it on the server. For Laravel it also writes `.env`, creates the database tables and protects the private files.
4. After that, every push to `main` deploys again.

The frontend and the backend each go to their own folder inside `public_html`. The pipeline adapts the frontend to its folder: page links, React and Vue router paths, and addresses of an earlier server.

On the server:

- Files that were in the folder before the first deploy and get replaced are kept in a `cpd-backup-…` folder.
- Uploads in `storage/` and your own changes in `.env` stay.
- Only files from an earlier deploy are ever deleted.

If the hosting firewall blocks GitHub, the open page finishes the setup from your browser.

## Privacy

The app has no server. Your token and passwords go from your browser only to GitHub's API and, if the firewall blocks GitHub, a one-time key goes to your own website. Nothing secret is stored in the browser. Delete the token on GitHub when you no longer need it.

## Run it yourself

```
npm install
npm run dev     # local page
npm test        # unit tests
```

`tests/e2e/run.sh` deploys a real Vite app and a real Laravel app to a local FTP server. It runs on every push.
