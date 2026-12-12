# Spanish (es) style glossary

Built 2026-12-10 from what the three `apps/<app>/messages/es.json` files actually say today (branch `deed-helpers`),
plus `docs/brand.md` and the brand-naming memory note. Counts below come from a scan of every EN/ES key pair.

## Why this exists

- **The owner does not read Spanish.** Reviewers (people or Claude) are the only check on the Spanish text, so
  every reviewer needs to apply the same rules.
- **One word per idea.** A parent who sees "solicitud" on one page and "pedido" on the next may think they are two
  different things. Choosing one word and sticking to it matters more than finding the perfect word.
- **Audience.** Spanish-speaking families in the US, many from Mexico and Central America, some with modest reading
  levels. Children aged about 5 to 12 read the kids' pages. Write neutral, warm Latin-American Spanish: everyday
  words, short sentences, no Spain-only words (*vosotros*, *ordenador*, *móvil*, *pulsar*) and no word-for-word
  copies of the English (calques).
- **How to use it:** when you write or review a Spanish string, check the term tables (section 2) and the style
  rules (section 3). Section 4 lists strings that already break a rule: fix those when you touch the namespace.
  Don't edit `es.json` just to follow this file without a reviewed change.

Key notation: `f:` = family app, `s:` = store app, `a:` = admin app, then the message key.

---

## 1. Register: tú or usted

**Decision: use tú everywhere, for every audience.** That is what the files do now: about 700 tú forms and fewer
than 15 real usted forms. The brand voice is warm and personal, and in US Hispanic marketing tú is the usual
choice for that voice. Mixing tú and usted on one screen sounds careless and is worse than either one alone.

| Audience | Namespaces | Register | Tone notes |
| --- | --- | --- | --- |
| Kids (5–12) | f:Kid, f:Gifts (kid views), f:Snap (not `Snap.parent`), f:Celebrate, f:Elf, f:DeedOffers.board | **tú** | Very short sentences, everyday words, exclamations are fine (`¡Inténtalo mañana!`). Say "un adulto" and "tu mamá o papá", never "tutor". |
| Parents / guardians | f:Parent, f:Register, f:RegisterPage, f:Address, f:PayUp, f:Surprise, f:Bonus, f:Notify, f:DeleteAccount, f:AccountDeleted*, f:OurData, f:Helpers.parent, f:DeedOffers.parent, f:Snap.parent, f:Gifts (parent actions) | **tú** | Friendly but precise. Money and privacy text must be very clear. |
| Legal pages (read by parents) | f:Privacy, f:Terms, f:TextMessages, s:StoreAgreement | **tú** | Plain-language style, like the English. Don't switch to formal legal usted. |
| Public neighbors / tippers / donors | f:Qr, f:Donate, f:Community, f:PayLater, f:News, f:HomePage, f:Partners, f:SeasonClosed, f:SeasonFrozen | **tú** | Warm and thankful. Readers are strangers, so explain each step simply. |
| Helpers and deed requesters (adults) | f:Helpers.accept, f:Helpers.page, f:DeedRequest | **tú** | As for neighbors. SMS bodies the parent sends from their own phone (`Helpers.parent.smsBody`) are written as the parent speaking to a friend: tú. |
| Store owners / reps | all of `store` | **tú** | Business-friendly but still tú (the store app is consistent). |
| Admin staff | all of `admin` | **tú** | Short and operational. Technical words (EIN, ACH, MFA, cron) can stay as they are. |

**Breaks found** (fix to tú):

| Key | Now | Should be |
| --- | --- | --- |
| f:Snap.parent.intro | "…hasta que **usted lo active**." | "…hasta que **lo actives**." |
| f:Snap.parent.maxHint | "**Déjelo** vacío…" | "**Déjalo** vacío…" |
| f:Snap.parent.stale | "…hasta que **usted lo lea y lo confirme**." | "…hasta que **lo leas y lo confirmes**." |
| f:Snap.parent.dashboardConfirm | "…**confirme** el nuevo aviso" | "…**confirma** el nuevo aviso" |
| f:Snap.parent.notesIntro | "**Su** hijo o hija no ve esto." | "**Tu** hijo o hija no ve esto." |
| f:Snap.parent.errors.changed | "**Inténtelo** otra vez." | "**Inténtalo** otra vez." |
| f:Snap.parent.errors.invalidMax | "**Escriba**… o **déjelo** vacío." | "**Escribe**… o **déjalo** vacío." |
| f:Snap.parent.errors.locked | "**Vuelva** a escribir **su** PIN…" | "**Vuelve** a escribir **tu** PIN…" |
| a:Settings.snapIntro | "**Manténgalo** APAGADO…" | "**Mantenlo** DESACTIVADO…" |

Not breaks: third-person sentences about someone else, e.g. `s:Reps.inviteIntro` "Recibirá un enlace…" (the rep)
or `a:StoreAdmin.ownerUnverifiedNote` "…confirmó su dirección" (the owner).

**Buttons where the user speaks to us** ("Text me the link", "Email me…"): the family app uses **"Envíenme…"**
(the user addresses the Spirit of Santa team, plural). Use that everywhere. Store breaks:
`s:RegisterPage.emailSubmit` "Envíame el enlace" → "Envíenme el enlace"; `s:Dashboard.gift.button` "Envíame mi
enlace de donación" → "Envíenme mi enlace de donación".

---

## 2. Fixed terms

"Use" is the one form to write. "Variants found" lists other forms that are in the files today (a key example
for each) and should be changed to the "Use" form.

### 2a. Brand and feature names

| English | Use | Notes | Variants found / avoid |
| --- | --- | --- | --- |
| Spirit of Santa | **Spirit of Santa** | Never translated, never with an article: "Spirit of Santa compra…", "de Spirit of Santa". | Avoid *Espíritu de Santa*, *el/la Spirit of Santa* (a:Fulfilment.buyIntro "la Spirit of Santa Elf Shop"). |
| Christmas Magic (= points) | **Magia Navideña** | Owner's choice. Both words capitalized, always. Uncountable: "**{n} de Magia Navideña**" (35 uses, 0 without "de"), "la Magia Navideña de tu hijo". Never a plural, never "puntos" in copy (0 leaks today). | f:Gifts.favoriteHowFunding "Magia de Navidad"; f:DeedOffers.board.shareText "magia navideña" (lowercase). |
| magic (bare, e.g. "Magic received") | **magia** | Lowercase when it isn't the full brand term: "Magia recibida", "Dar magia extra". | — |
| Bonus magic | **Magia extra** / "magia extra" mid-sentence | 8 uses. | f:OurData.purpose.bonus "Bono de Magia Navideña" → "Magia extra". |
| Snap a Gift | **Foto de un regalo** | Feature name: capital F, rest lowercase, even mid-sentence. Grammatically **feminine** (agrees with *foto*): "Foto de un regalo está **activada / desactivada**". | Masculine forms: f:Privacy.sections.snap.body ("APAGADO… lo actives… apagarlo"), a:PhotoGifts.switchOff, a:PhotoGifts.errors.off, a:Shop.switchOff. |
| Kids' favorites | **Favoritos de los niños** | Feature name, capital F. Generic use stays lowercase ("compartir como favorito de los niños"). | — |
| Elf Shop | **Tienda de los duendes** | Feature name, capital T, even mid-sentence ("en la Tienda de los duendes"). Never just "la tienda" (that means a partner store). | a:Fulfilment.buyIntro "Spirit of Santa Elf Shop" (English left in); a:Shop.switchOff, a:Shop.addTitle "la tienda"; a:Shop.navLabel lowercase. |
| Secret Santa (anonymous donor) | **Santa Secreto**, plural **Santas Secretos** | Capitalized like a name. "Hazte Santa Secreto". | — |
| Santa | **Santa** | Never *Papá Noel* or *Santa Claus* (0 uses; keep it that way). | — |
| Santa's elves / elf | **los duendes de Santa** / **duende** | Never *elfo*. | — |
| North Pole / North Star | **Polo Norte** / **Estrella Polar** | — | — |
| Our stores (page) | **Nuestras tiendas** | Page name; in quotes when mentioned in a sentence. | — |
| Founding partner | **socio fundador** (pl. socios fundadores) | Fee: "cuota de socio fundador". | — |
| Surprise gift | **regalo sorpresa** (pl. regalos sorpresa) | "sorpresa" doesn't take a plural here. | — |

### 2b. Deeds, thanks and money

| English | Use | Notes | Variants found / avoid |
| --- | --- | --- | --- |
| good deed / deed | **buena acción** (pl. buenas acciones) | 145 of 149 uses. Short "acción" is fine after the first mention. "Do a good deed" = "Haz una buena acción"; "record" = "registrar". | Never *buena obra*, *hazaña*, *tarea*. |
| "Other" (deed choice) | **Otra cosa** | Quote it as "Otra cosa". | — |
| good-deed helper / helper | **ayudante de buenas acciones** / **ayudante** | 59 uses. "trusted adults" = "adultos de confianza". | Don't confuse with the admin AI "asistente de búsqueda" (search helper), which is correct as it is. |
| AI helper (family copy) | **un ayudante de computadora (IA)** | Kid/parent-friendly. Admin copy can say just "la IA". | — |
| deed offer (helper offers a deed) | **oferta** (de buena acción) | 14 uses, correct meaning ("oferta de ayuda"). In headings, consider "Buenas acciones que te ofrecen", because "Ofertas" alone can read as "sales/deals". | f:Notify.kinds.requests.label "Ofertas de buenas acciones" is worth rewording. |
| deed request / ask for a deed | noun **solicitud** (de buena acción); verb **pedir** ("Pide una buena acción") | Family has 17 "solicitud" vs 11 "pedido". "Pedido" means a purchase order (and the store app uses it that way), so don't use it for requests. | "pedido": f:DeedRequest.newsNote, .sent, .confirm.title, .confirm.intro, .confirm.done, .confirm.busy; f:DeedOffers.sharing.title; f:DeedOffers.board.shareText ("cada pedido"). |
| tip / tip (verb) | **propina** / **dejar una propina** | 47 of 47. Consistent. Keep it. | — |
| thank / say thanks | **agradecer** / **dar las gracias** | — | — |
| thank-you note | **nota de agradecimiento**; "nota" after first mention | — | — |
| gift (a present on a wish list) | **regalo** | 215 uses. | Never *obsequio*. |
| gift / give (money: donation, Secret Santa giving) | **donación** / **donar** | In process text (pools, sharing, fees, receipts, admin) money is always "donación". A warm owner-approved sentence may call money "tu regalo" when it clearly means money (f:Donate.intro, f:Community.intro "Tu regalo se convierte en Magia Navideña"). Never use "regalo" for money and for a present in the same sentence. | "regalo" for money in process text: f:Community.how (mixes both in one sentence), f:Community.received, f:HomePage.santaBody, f:HomePage.bandShareLabel, f:HomePage.bandSharedNote, a:AuditActions.donations_split, a:Donations.reason.seasonOver, a:Donations.errors.seasonOver. |
| donor | **donante** | — | Not *donador*. |
| donation link / gift link | **enlace de donación** (store) / **enlace para donar** (child page) | — | — |
| pool / shared equally | **fondo** / **repartir en partes iguales** | — | — |
| whole program (gift choice, 2026-12-12) | **todo el programa** | "Da Magia Navideña a todo el programa"; admin "las de \"todo el programa\"". | Not *programa entero*, *programa completo*. |
| kids near me / near you (gift choice) | **niños cerca de ti** | tú register in every sentence that speaks to the donor ("las donaciones para los niños cerca de ti"). Only the radio label, which the donor says in the first person like the English "kids near me", is "Da Magia Navideña a los niños cerca de mí"; admin copy quoting that label says "niños cerca de mí". It means ONE exact ZIP code, not a radius. | Not *niños cercanos*, *niños de tu zona*. |
| unrestricted (gift) | **sin restricciones** | "una donación sin restricciones". | Not *libre*, *no restringida*. |
| general fund | **fondo general** | Admin copy. | — |
| donor acknowledgment (the box ticked before paying) | **confirmación del donante** | Admin copy (a:Donations review texts). The box itself is a full "Entiendo que…" sentence. | Not *reconocimiento* (a calque). |
| after the platform fee | **después de descontar la comisión (de la plataforma)** | The fee is taken off the gift. | Calque *después de una comisión* (it reads "after some fee happened"). || share-out (Dec 1) | **reparto** | Admin only. Family copy says "se reparten". | — |
| receipt | **recibo** | 19 of 19. | Not *comprobante*. |
| fee: platform % | **comisión** | Admin and Terms. | — |
| fee: $5 per child, partner fee | **cuota** ("cuota de registro", "cuota de socio fundador"); "un pago de $5" is fine in sentences | — | — |
| amount of money | **monto** | "Cantidad" is for counts of things. | Money called "cantidad": f:Snap.parent.errors.invalidMax, a:Deeds.errors.invalidAmount (fix when touched). |
| card | **tarjeta** | — | — |
| refund | **reembolso** / **reembolsar** | — | — |
| pay later (by text) | **pagar más tarde** | 11 of 12. "Pagar más tarde por mensaje de texto" is the feature title. | f:Helpers.accept.point4 "pagar después". |
| finish gifts / pay-up | **completar regalos** | Parent copy. Admin: "pago para completar regalos". | — |
| fully funded | **completo** (gift), "se completó" | 30 uses. | "financiado" (means financed, as in a loan): f:HomePage.step3Body, s:Items.colFunded, s:Items.statFullyFunded. |
| secured / locked (gift at full funding) | **asegurado** | 14 of 14. | — |
| store keeps one aside / held | **apartar** / **guardado** | Store and admin copy. | — |
| PIN lock / sign-in lock | **bloquear** / **bloqueado**; unlock = **desbloquear** | Only for the parent-area PIN, sign-in and dates. Never for gifts. | — |
| unfinished gifts drop off | **los regalos incompletos salen de la lista** | — | — |
| price / item | **precio** / **artículo** (store catalog) | Kid and parent screens say "regalo" for the same thing. "producto" only for what the AI identified in a photo. | — |
| order (store) | **pedido** | Store and admin only. | — |
| ship / deliver | **enviar** / **entregar** | — | — |
| tax | **impuestos** | — | — |
| wrapping | **envoltura** | — | — |

### 2c. People

| English | Use | Notes | Variants found / avoid |
| --- | --- | --- | --- |
| parents (group) | **los padres** | Covers mothers and fathers. | — |
| a parent (one person) | **un padre o una madre**; in legal/consent text **padre, madre o tutor** | Kid pages: **tu mamá o papá**. Admin: "el padre o la madre". | f:Terms.sections.snap.body "Con el permiso de un padre" (reads as "a father") → "Con el permiso de su padre, madre o tutor". Avoid the slash "padre/madre" (a:Fulfilment.forWhom, a:Fulfilment.notice.emailed, a:Fulfilment.notice.pending). |
| guardian | **tutor** | "tutor legal" only in the consent checkbox. | — |
| grown-up / adult | **adulto** | Kid pages: "Pregúntale a un adulto". | — |
| child / kid | **niño** (generic, plural "niños") | — | Not *peque*, *chamaco*, *nene*. |
| your child / children (to a parent) | **tu hijo o hija** (singular, gender unknown) / **tus hijos** (plural) | Singular "tu hijo" alone is used 13 times today and is acceptable in headings. Prefer "tu hijo o hija" in sentences. | — |
| neighbor | **vecino** | — | — |
| store owner | **dueño** (de la tienda) | 21 uses. | a:Fulfilment.errors.overLimit "el responsable" → "el dueño". |
| store rep | **representante** | 20 of 20. Never "rep". | — |
| our team | **nuestro equipo** / **el equipo de Spirit of Santa** | — | — |
| visitor | **visitante** | — | — |

### 2d. Places, screens and season

| English | Use | Notes | Variants found / avoid |
| --- | --- | --- | --- |
| parent area | **área de padres** (lowercase mid-sentence; "Área de padres" as a title) | 44 of 45. | f:Privacy.sections.rights.body "panel de padres". |
| parent PIN | **PIN de padres** (el PIN) | 10 of 11. | f:Privacy.sections.snap.body "PIN de padre". |
| QR code / QR page | **código QR** / **página QR** (pl. páginas QR) | — | — |
| wish list | **lista de deseos**; "lista" after first mention | 51 of 51. | Not *carta* or *lista de regalos*. |
| family nickname | **apodo familiar**; on QR pages "De la familia …" | — | Not *sobrenombre*. |
| display name | **nombre público** | — | f:Privacy.sections.public.body "nombre para mostrar" (calque). |
| family account | **cuenta familiar** | — | — |
| dashboard | **panel** | — | Not *tablero*. |
| Settings (admin page) | **Ajustes** | "Configuración de la temporada" is a different page and its name is fine. | a:StoreAdmin.gifts.noBadge "(Configuración)" → "(Ajustes)". |
| Email settings (family) | **Correos que recibes** | — | — |
| season | **temporada** | 84 of 84. | — |
| freeze / freeze date / emergency freeze | **congelar** / **fecha de congelación** / **congelación de emergencia** | "Las listas de deseos se congelan el 1 de diciembre". | — |
| Privacy Policy / Children's Privacy Notice / Terms of Service | **Política de privacidad** / **Aviso de privacidad infantil** / **Términos del servicio** | Only the first word is capitalized. | — |
| consent | **consentimiento** | — | — |
| delivery address / ZIP code | **dirección de entrega** / **código postal** | Explain ZIP+4 once if needed. | — |

### 2e. Accounts, tech and UI verbs

| English | Use | Notes | Variants found / avoid |
| --- | --- | --- | --- |
| sign in / sign out | **iniciar sesión** / **cerrar sesión** | — | Not *loguearse*, *acceder*. |
| email (the thing) | **correo**; field labels and legal text: **correo electrónico** | 98 of 117. | Never *email* / *e-mail* as a Spanish word. |
| to email someone | **enviar por correo** / "Te enviaremos un correo" | — | — |
| text message / to text | **mensaje de texto** (then "mensaje"); **enviar un mensaje de texto** | — | Not *textear*, *SMS* in user copy (keep "STOP"/"START" keywords in English: carriers require them). |
| phone | **teléfono** | Don't mix "celular" and "teléfono" on one screen. | — |
| link | **enlace** | 94 of 96 (the other 2 are `{link}` placeholders). | Not *link*, *vínculo*. |
| app | **app** | — | — |
| online | **en línea** | — | Not *online*. |
| password / code | **contraseña** / **código** | — | — |
| tap / click | **toca** (mobile first) | — | "Pulsa / pulsar": f:DeedRequest.confirm.intro, f:DeedRequest.confirm.busy. "Presiona": f:News.confirm.intro. "Haz clic": f:Helpers.accept.newsConfirm. |
| enter (type) | **escribe** | 50 uses. | "ingresa" (f:Qr.payHint) is acceptable for card details but don't spread it. |
| turn on / off (a switch) | **activar** / **desactivar**; state **activado(a)** / **desactivado(a)** | Agree with the noun. | "apagar/apagada": f:Snap.parent.off, .turnOff, .turnOffNote, .errors.off, f:Privacy.sections.snap.body. |
| add | **agregar** | 68 uses (Latin American). | "añadir" (11): f:Snap.parent.confirmIntro, .confirmYes, .waitingIntro and admin PhotoGifts.*. |
| remove (from a list) / delete (account, record) / erase (data) | **quitar** / **eliminar** / **borrar** | — | Never *remover*. |
| save | **guardar** | — | Never *salvar*. |
| expire | **vencer** ("vence en 24 horas") | 28 uses. | Not *caducar*, *expirar*. |
| unsubscribe | **cancelar la suscripción** | — | f:DeedRequest.news "Date de baja". |
| approve / hide / pending | **aprobar** / **ocultar** / **pendiente** | — | — |
| again | **otra vez** or **de nuevo** | Both are natural. On kids' pages prefer "otra vez". | — |
| Done! / Thank you! | **¡Listo!** / **¡Gracias!** | — | — |

---

## 3. Style rules

### Punctuation and spelling
- **¿…? and ¡…!** always as pairs (today: 0 missing, so keep it that way). They go where the question starts, even
  mid-sentence: "Si no puedes dar ahora, ¿quieres dejar una nota?"
- **Accents are required, including on capitals:** *Área, Él, Únete, Sí*. Common traps: *tú* (you) / *tu* (your),
  *él* / *el*, *sí* (yes) / *si* (if), *más* / *mas*, *está* / *esta*, *aún* (still) / *aun* (even), *qué/cómo/cuándo*
  in questions. Write **solo** and **este** without accents (current RAE rule; today 0 *sólo*).
- **ñ** is never replaced (*niño*, *año*, *contraseña*).
- **Quotes:** straight double quotes `"…"` (46 uses; escaped as `\"` in JSON). Fix the odd ones: curly “” in
  f:Kid.thankNote and s:RegisterPage.sentBody, «» in f:Qr.payHint.
- **Ellipsis:** the single character `…` ("Compartir…"), not three dots.
- **Abbreviations:** "p. ej.", "EE. UU." (with spaces, as they are now).

### Capitals (Spanish uses sentence case)
- Titles, buttons and headings: only the first word and proper names get a capital: "Agregar un artículo",
  "Política de privacidad", not "Agregar Un Artículo".
- Months and weekdays are lowercase: "1 de diciembre", "el lunes" (0 errors today).
- **Navidad** has a capital; **navideño/a** doesn't, except in the brand term **Magia Navideña**. Mid-sentence
  "feliz Navidad": fix f:Qr.notes.merryChristmas "¡Gracias y Feliz Navidad!" → "¡Gracias y feliz Navidad!".
- Feature names keep their first capital mid-sentence: Foto de un regalo, Favoritos de los niños,
  Tienda de los duendes, Nuestras tiendas, Santa Secreto. Generic screens don't: área de padres, lista de deseos,
  página QR.
- ALL CAPS is used for emphasis in admin and legal text ("YA SE MUESTRAN", "ACTIVADA") to match the English. Don't
  add more.

### Numbers, money, dates (match what the code prints)
The code formats `{amount}`, `{date}` and numbers with the `es-US` locale (`packages/lib/src/format.ts`,
`locales.ts`). Literal numbers in the text must look the same:
- **Money:** `$` before the number, comma for thousands, point for decimals: `$5`, `$12.50`, `$1,000`. This is
  what es-US prints (`$1,234.50`) and what US Spanish speakers see every day. Don't write *US$*, *USD* or *5 $*.
  The whole site is in US dollars, so "dólares" is only needed when a sentence asks someone to type an amount.
- **Typed examples must use a point:** "como 40 o 39.99". The amount parser (`parseDollarsToCents`) rejects
  "39,99".
- **Decimals in Christmas Magic:** "42.5 de Magia Navideña" (point, as the code prints it).
- **Percent:** no space: `10%`, `100%` (es-US prints "10%"). Fix: a:Shop.priceParts and a:Shop.intro use "10 %".
- **Dates:** "1 de diciembre", with the year "1 de diciembre de 2026", "el {date}" before a date placeholder.
  Never "diciembre 1".
- **Times:** "3:30 p.m.", "a medianoche, hora del Centro".
- Spell out small counts in running text when it reads more naturally ("una vez", "dos decimales"); keep digits for
  money, dates and limits ("48 horas", "5 intentos").

### Gender-inclusive approach (what the files do, keep doing it)
- Generic masculine plurals for groups: *los niños, tus hijos, los padres, los vecinos*. This is standard and easy
  to read.
- Name both when talking about **one** person whose gender we don't know and it matters: *tu hijo o hija*,
  *un padre o una madre*, *padre, madre o tutor* (legal/consent), *tu mamá o papá* (kids' pages).
- **Never** use *niñ@s*, *niñxs*, *niñes* or slashes like *padre/madre* (0 uses of @/x/e today; 3 slashes in admin,
  see 2c). Many readers find them hard to read, and screen readers mangle them.
- Adjectives and participles agree with the noun they describe: "la tienda **está aprobada**", "Foto de un regalo
  **está activada**", "¡**Hecha**!" (una buena acción).

### Buttons and short labels
- Buttons are **infinitives** (38 of 43): "Guardar", "Continuar al pago", "Copiar enlace", "Agregar un artículo".
- Exception: buttons where the user speaks to us use **"Envíenme…"** (section 1). The home call to action
  "Hazte Santa Secreto" is fine as it is.
- Saved / status messages: past participle with a period: "Guardado.", "Dirección guardada."

### Plain, natural Spanish (no calques)
The current files are clean of the usual calques. Keep it that way. Never use:

| Don't write | Write | Why |
| --- | --- | --- |
| aplicar (to apply for) | solicitar, inscribirse | "aplicar" means to apply a coat/rule |
| remover | quitar | "remover" means to stir |
| salvar (save) | guardar | "salvar" means to rescue |
| chequear | revisar | anglicism |
| hacer sentido | tener sentido | calque |
| eventualmente (eventually) | con el tiempo, al final | "eventualmente" means "possibly" |
| soportar (support) | apoyar, admitir | "soportar" means to put up with |
| asistir (assist) | ayudar | "asistir" means to attend |
| colectar | reunir, recaudar | calque |
| en orden de | para | calque |
| darle click / clickear | toca | mobile-first, natural |
| email, online, link | correo, en línea, enlace | see 2e |

Reading level: one idea per sentence, about 20 words at most on kids' and public pages. Use everyday verbs (*dar,
poner, ver, pedir*) rather than formal ones (*efectuar, realizar, proporcionar*). Address the reader directly
("Escribe tu PIN") instead of in the passive voice ("El PIN debe ser ingresado").

### ICU and tags (don't break the code)
- Keep every `{placeholder}` spelled exactly as in English. Never translate the name inside the braces.
- Keep rich-text tags exactly: `<b>…</b>`, `<gold>…</gold>`, `<notice>…</notice>`. Translate only the text between
  them.
- Plurals: `{count, plural, one {…} other {…}}`. Spanish needs `one` and `other`. `other` covers 0, decimals and
  millions (Spanish also has a `many` category for 1,000,000 and up, which falls back to `other`). `=0 {…}` is
  optional. Inside a branch `#` is the number: "Faltan # noches".
- Article before a placeholder that is a number of Magia Navideña: "{points} **de** Magia Navideña" (never
  "{points} Magia Navideña").
- Keep the carrier keywords STOP, START, HELP in English inside SMS text.

---

## 4. Fix list (breaks found on 2026-12-10)

Fix these the next time someone edits the namespace. Each item points to the rule above. Rows fixed by the
2026-12-10 review (report: [es-review-2026-12-10.md](es-review-2026-12-10.md)) have been removed; these remain.

| # | Rule | Keys |
| --- | --- | --- |
| 13 | área de padres, PIN de padres, nombre público (§2d) | f:Privacy.sections.rights.body, f:Privacy.sections.snap.body, f:Privacy.sections.public.body |
| 15 | toca (§2e) | f:DeedRequest.confirm.intro, f:DeedRequest.confirm.busy (now "Presiona"/"presionar" instead of Spain-only "Pulsa"), f:News.confirm.intro, f:Helpers.accept.newsConfirm |
| 17 | agregar, not añadir (§2e, low priority) | f:Snap.parent.confirmIntro, .confirmYes, .waitingIntro |
| 19 | quotes, percent, feliz Navidad (§3) | f:Kid.thankNote |
| 21 | "Funciona una vez" → "Solo se puede usar una vez" (§3 plain Spanish) | f:Qr.showQr, f:DeedOffers share note |
| 22 | monto vs cantidad in amount forms: owner decision, all five forms in one batch or none (§2b) | f:Qr.*, Donate.*, Bonus.*, Community.*, PayLater.* amount/other/otherAmount/errors.amount |

## Keeping this file current
- If a new recurring term appears in English, add a row here **before** translating it in more than one place.
- If the owner changes a brand term (as with "Magia Navideña"), update §2a and the brand-naming memory note.
- When a fix-list item is done, delete its row.
