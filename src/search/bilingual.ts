// Issue #1126: one fixed EN<->FR term table for the product and workplace
// memory vocabulary: access, product, team, HR, finance, customers and IT
// operations. It holds no industry, place, number or date words. Lexical
// search adds the translations of the query terms to its broad OR query only,
// as exact words, so an English query can reach a French record and the
// reverse with no model server. The table changes the query text only: it
// never reaches the authorization predicate or the stored records.
//
// Each entry is english=french. A side of several words joins them with '+';
// each word of one side then translates to all words of the other side.
const PAIRS = `
access=accès admin=administrateur administrator=administrateur answer=réponse approval=validation approve=valider
deletion=suppression delete=supprimer event=événement evidence=preuve grant=autorisation history=historique
knowledge=connaissance learning=apprentissage member=membre memory=mémoire organization=organisation
owner=propriétaire policy=politique record=enregistrement recording=enregistrement research=recherche
review=revue revocation=révocation revoke=révoquer role=rôle rule=règle search=recherche setting=paramètre
share=partager sharing=partage skill=compétence storage=stockage summary=résumé task=tâche team=équipe
user=utilisateur project=projet decision=décision meeting=réunion request=requête+demande password=mot+passe
backup=sauvegarde restore=restauration recovery=reprise disaster=sinistre outage=panne failure=panne
server=serveur database=base+données data=données rollout=déploiement deployment=déploiement deploy=déployer
certificate=certificat renewal=renouvellement expiry=expiration login=connexion key=clé signing=signature
identity=identité alert=alerte monitoring=supervision duty=astreinte oncall=astreinte limit=limite
rate=taux+tarif channel=canal timeline=chronologie network=réseau security=sécurité safety=sécurité
penetration=intrusion vulnerability=vulnérabilité compliance=conformité confidentiality=confidentialité
agreement=accord contract=contrat subcontractor=sous+traitant supplier=fournisseur vendor=fournisseur
delivery=livraison delay=retard late=retard order=commande product=produit feature=fonctionnalité
customer=client offer=offre discount=remise price=prix pricing=tarif subscription=abonnement trial=essai
invoice=facture invoicing=facturation billing=facturation payment=paiement increase=hausse decrease=baisse
expense=frais reimbursement=remboursement refund=remboursement receipt=justificatif account=compte
closing=clôture analysis=analyse report=rapport hiring=recrutement recruitment=recrutement employee=salarié
staff=personnel training=formation engineer=ingénieur manager=responsable director=directeur
management=direction onboarding=accueil+intégration checklist=liste list=liste remote=télétravail
telework=télétravail work=travail leave=congé vacation=congé holiday=vacances salary=salaire payroll=paie
freeze=gel+gelé departure=départ survey=enquête complaint=plainte interview=entretien office=bureau
relocation=déménagement building=bâtiment committee=comité steering=pilotage schedule=calendrier+planning
calendar=calendrier deadline=échéance procedure=procédure process=processus quality=qualité
retention=conservation duration=durée call=appel phone=téléphone portal=portail new=nouveau old=ancien
annual=annuel yearly=annuel quarterly=trimestriel quarter=trimestre monthly=mensuel weekly=hebdomadaire
daily=quotidien nightly=nocturne year=année month=mois week=semaine day=jour hour=heure
`;

// The most translated terms that one query adds, over all its key terms.
export const MAX_TRANSLATED_TERMS = 16;

// Pure. The lookup key of a word: lower case, with no accent.
function fold(word: string): string {
  return word.normalize('NFD').replace(/\p{M}/gu, '').toLocaleLowerCase();
}

function buildTable(text: string): ReadonlyMap<string, readonly string[]> {
  const table = new Map<string, string[]>();
  const add = (from: string, to: readonly string[]): void => {
    const key = fold(from);
    const known = table.get(key) ?? [];
    table.set(key, [...known, ...to.filter((word) => word !== from && !known.includes(word))]);
  };
  for (const pair of text.trim().split(/\s+/u)) {
    const [english, french, extra] = pair.split('=');
    if (english === undefined || french === undefined || extra !== undefined || english === '' || french === '') {
      throw new Error(`The bilingual pair ${pair} is not valid.`);
    }
    const englishWords = english.split('+');
    const frenchWords = french.split('+');
    for (const word of englishWords) add(word, frenchWords);
    for (const word of frenchWords) add(word, englishWords);
  }
  for (const [key, words] of table) if (words.length === 0) table.delete(key);
  return table;
}

const TABLE = buildTable(PAIRS);

// Pure. The forms of one word to look up: the word, then a singular form.
function lookupForms(word: string): readonly string[] {
  const folded = fold(word);
  const forms = [folded];
  if (folded.length > 4 && folded.endsWith('ies')) forms.push(`${folded.slice(0, -3)}y`);
  if (folded.length > 3 && /[sx]$/u.test(folded)) forms.push(folded.slice(0, -1));
  return forms;
}

// Pure. The translations of one word, or none when the table does not hold it.
export function translationsOf(word: string): readonly string[] {
  for (const form of lookupForms(word)) {
    const found = TABLE.get(form);
    if (found !== undefined) return found;
  }
  return [];
}

// Pure. The regular plural of a table word, or none when it ends in s, x or z.
function pluralOf(word: string): string | null {
  if (/[sxz]$/u.test(word)) return null;
  if (/eau$|au$/u.test(word)) return `${word}x`;
  if (/[^aeiou]y$/u.test(word)) return `${word.slice(0, -1)}ies`;
  return `${word}s`;
}

// Pure. The translations of the key terms in query order, each as the exact
// table word and its regular plural, without a key term or a repeat, and at
// most MAX_TRANSLATED_TERMS.
export function translatedTerms(keyTerms: readonly string[]): readonly string[] {
  // Search keeps accents, so a word that differs from a key term only by an accent is still added.
  const seen = new Set(keyTerms.map((term) => term.toLocaleLowerCase()));
  const terms: string[] = [];
  for (const term of keyTerms) {
    for (const translation of translationsOf(term)) {
      const plural = pluralOf(translation);
      for (const form of plural === null ? [translation] : [translation, plural]) {
        if (terms.length >= MAX_TRANSLATED_TERMS) return terms;
        if (seen.has(form)) continue;
        seen.add(form);
        terms.push(form);
      }
    }
  }
  return terms;
}
