# Putting "Request from Santa" in the Chrome and Edge stores

**Status 2027-01-01: approved by Google and public in the Chrome store (1.0.2); the site links to it. Edge store: not done yet.**

Built 2026-12-26 (`apps/extension`). The website part goes live with a normal push. The add-on itself must be uploaded by
the owner, because the stores need an account, a fee and an identity check.

## Try it yourself first (no store needed)
1. `cd apps/extension`, then `node build.mjs`.
2. Chrome: open `chrome://extensions` (Edge: `edge://extensions`), switch on **Developer mode**, press **Load unpacked**, pick
   `apps/extension/dist/unpacked`. Pin it: puzzle icon, then the pin.
3. On the live site open `/parent/browser` (PIN). Your child needs Snap a Gift on, with the new notice confirmed. Press **Make a code**.
4. Press the add-on's button, type the code, open a toy's page at Walmart, Target, Amazon and LEGO and send one from each.
5. Say yes or no in the parent area. Tell Claude about any shop where the name or price is wrong or missing.

## Upload
`npm run package -w extension` makes `apps/extension/dist/request-from-santa-<version>.zip`. The same file goes to both stores.

**Chrome** (https://chrome.google.com/webstore/devconsole): register, pay the one-time fee, switch on 2-step verification,
New item, upload the zip, fill in the texts below, visibility **Unlisted** first. Review: usually days, sometimes weeks.

**Edge** (https://partner.microsoft.com/dashboard/microsoftedge): register (no fee), New extension, upload the same zip, same texts,
visibility **Hidden** first. Review: up to about seven business days.

## After each store shows the add-on's id (32 letters)
Send Claude the id and the store link. Two lines in `packages/lib/src/page-requests.ts`: the id in `EXTENSION_IDS` (**without this
the store's copy can't connect**, and a reviewer sees an error, so do it right after the first upload, before pressing Submit) and
the link in `EXTENSION_STORE_LINKS` (this also shows the "Browser button" link in the parent area). Then push.

## Texts for the store page
**Name:** Request from Santa  |  **Category:** Shopping  |  **Languages:** English, Spanish

**Short description:** Found a present online? Ask Spirit of Santa for it with one tap. A grown-up says yes first.

**Long description:**
> Spirit of Santa turns children's good deeds into Christmas presents. With this button, a child in a Spirit of Santa family can ask
> for a present they found in an online shop.
>
> How it works: open the present's page, press the button, pick your name, tap "Request from Santa". A parent sees the request
> first and says yes or no. Only then do Santa's helpers look for the present.
>
> For parents: you link the browser with a one-time code from your parent area and choose which children may use it. You can unlink
> it at any time. Nothing about a page is sent without a tap. The add-on does not collect the pages your child visits, shows no ads and sells nothing.
>
> You need a free Spirit of Santa family account: https://www.spiritofsanta.com

**Spanish long description:**
> Spirit of Santa convierte las buenas acciones de los niños en regalos de Navidad. Con este botón, un niño de una familia de Spirit of
> Santa puede pedir un regalo que encontró en una tienda en internet.
>
> Cómo funciona: abre la página del regalo, toca el botón, elige tu nombre y toca "Pídeselo a Santa". Primero un adulto ve la
> solicitud y dice que sí o que no. Solo entonces los ayudantes de Santa buscan el regalo.
>
> Para los padres: vinculas el navegador con un código de un solo uso de tu área de padres y eliges qué niños pueden usarlo. Puedes
> desvincularlo cuando quieras. Nada sobre una página se envía sin un toque. La extensión no recopila las páginas que visita tu hijo, no muestra anuncios y no vende nada.
>
> Necesitas una cuenta familiar gratuita de Spirit of Santa: https://www.spiritofsanta.com

**Pictures:** `docs/store-listing/` (1280 x 800). **Icon:** `apps/extension/static/icons/128.png`.
**Privacy policy:** https://www.spiritofsanta.com/privacy

## Answers to the stores' privacy questions
- **Single purpose:** lets a child ask their parent for the present shown on the open shop page.
- **activeTab:** to read the name, price, picture address, barcode number and link of the present on the page that is open when the button is pressed.
- **scripting:** to run that one read on that one page. No code runs on any page before the button is pressed.
- **Remote code:** no. All code is in the package.
- **Data collected:** *Website content* (the present's details) and *Web history*: tick it, because a request holds the link of the one page
  the child chose to send. *Authentication information*: a one-time link code. Nothing else.
- **Tick all three promises:** not sold, not used for anything unrelated, not used for credit decisions.
- **Is it made for children?** Children use it with a parent's permission, after a parent links it. Answer honestly if the form asks; a
  lawyer should look at this answer (docs/legal/lawyer-packet.md §5c).

## Notes for the reviewer (Chrome "Test instructions", Edge "Notes for certification")
Reviewers can't create a family with a registered child themselves. Make a separate test family on the live site (your own email with
`+review`), register one made-up child, turn on Snap a Gift, and give the reviewer its email, password and PIN in that box only. Say:
"Sign in, open /parent/browser, enter the PIN, make a code, type it into the add-on, open any product page and press the button."
Delete that family after the review. Asking for new presents is closed from the last day to ask until Dec 26, so submit outside that time.
