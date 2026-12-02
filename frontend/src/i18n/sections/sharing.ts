export const sharing = {
  shareAbsent: { fr: 'Absent de la source', en: 'Absent from source' },
  shareBlank: { fr: 'Vide', en: 'Blank' },
  shareBoxCode: { fr: 'Code de la boîte', en: 'Box code' },
  shareBoxPages: {
    fr: 'Pages des résultats de recherche',
    en: 'Search result pages',
    ja: '検索結果のページ切り替え',
  },
  shareBoxSearchHint: {
    fr: 'Code de boîte',
    en: 'Box code',
    ja: '容器コード',
  },
  shareConfirmExpansion: {
    fr: 'La sélection divulgue des informations supplémentaires. Confirmer autorise explicitement cette extension.',
    en: 'The selection discloses additional information. Confirming explicitly authorizes this expansion.',
  },
  shareConfirmRecapture: {
    fr: 'Une nouvelle capture de la source actuelle sera créée pour cette révision. Les captures précédentes ne seront pas réécrites.',
    en: 'A new capture of the current source will be created for this revision. Earlier captures will not be rewritten.',
  },
  shareDirectEntry: { fr: 'Saisie directe', en: 'Direct entry' },
  shareEphyrae: { fr: 'Éphyrules', en: 'Ephyrae' },
  shareErrorBox: {
    fr: 'Cette boîte ne peut pas être partagée : elle est indisponible, fusionnée ou hors de la structure active. Vérifiez la boîte auprès d’un administrateur.',
    en: 'This box cannot be shared: it is unavailable, merged or outside the active institution. Check the box with an administrator.',
  },
  shareErrorChanged: {
    fr: 'Les données ou la politique ont changé pendant la lecture. Actualisez l’aperçu ou la page avant de poursuivre.',
    en: 'The data or policy changed during the read. Refresh the preview or page before continuing.',
  },
  shareErrorConfiguration: {
    fr: 'Le partage n’est pas encore configuré : les limites de validité doivent être définies côté serveur. La création, la prolongation et la régénération restent indisponibles. Les partages existants restent consultables selon vos droits.',
    en: 'Sharing is not configured yet: lifetime limits must be set on the server. Creation, extension and regeneration remain unavailable. Existing shares can still be inspected according to your permissions.',
  },
  shareErrorDates: {
    fr: 'Saisissez des dates futures en UTC, dans les limites indiquées. L’invitation doit expirer au plus tard à la fin de l’accès. Un accès avec invitation en attente ne peut pas finir avant celle-ci.',
    en: 'Enter future UTC dates within the indicated limits. The invitation must expire no later than access. Access with a pending invitation cannot end before that invitation.',
  },
  shareErrorDelivery: {
    fr: 'L’envoi des invitations est désactivé côté serveur. Contactez un administrateur avant de créer ou régénérer une invitation.',
    en: 'Invitation delivery is disabled on the server. Contact an administrator before creating or regenerating an invitation.',
  },
  shareErrorDisclosure: {
    fr: 'Cette sélection n’est pas valide. Vérifiez les champs obligatoires et leurs dépendances, puis recalculez l’aperçu.',
    en: 'This selection is invalid. Check required fields and their dependencies, then recalculate the preview.',
  },
  shareErrorEmail: {
    fr: 'Saisissez une adresse e-mail valide pour le destinataire.',
    en: 'Enter a valid recipient email address.',
  },
  shareErrorExists: {
    fr: 'Un partage non révoqué existe déjà pour cette boîte et cette adresse. Retrouvez-le dans les envois pour le modifier.',
    en: 'A non-revoked share already exists for this box and email address. Find it in outgoing shares to edit it.',
  },
  shareErrorExpired: {
    fr: 'Cet accès a expiré. Contactez la structure source pour demander sa prolongation.',
    en: 'This access has expired. Contact the source institution to request an extension.',
  },
  shareErrorFrozen: {
    fr: 'La capture figée n’est pas disponible dans cet environnement. Choisissez les données actualisées, ou contactez un administrateur pour faire configurer la capture.',
    en: 'Frozen capture is unavailable in this environment. Choose live data, or contact an administrator to configure captures.',
  },
  shareErrorInvitation: {
    fr: 'Cette invitation est indisponible : le lien peut être invalide, remplacé, déjà accepté ou révoqué. Consultez vos partages reçus ou demandez un nouveau lien à la structure source.',
    en: 'This invitation is unavailable: the link may be invalid, replaced, already accepted or revoked. Check your received shares or request a new link from the source institution.',
  },
  shareErrorInvitationExpired: {
    fr: 'L’invitation a expiré. Demandez un nouveau lien à la structure source.',
    en: 'The invitation has expired. Request a new link from the source institution.',
  },
  shareErrorMismatch: {
    fr: 'Cette invitation ne correspond pas au compte connecté. Déconnectez-vous, puis rouvrez le lien original avec le compte destinataire. Merci de contacter un administrateur en cas de difficulté.',
    en: 'This invitation does not match the signed-in account. Sign out, then reopen the original link with the recipient account. Please contact your administrator if you need help.',
  },
  shareErrorNetwork: {
    fr: 'La réponse du serveur n’a pas pu être confirmée. Vérifiez la connexion et actualisez le suivi avant de renouveler une action. Une écriture peut déjà avoir été enregistrée.',
    en: 'The server response could not be confirmed. Check the connection and refresh tracking before repeating an action. A write may already have been recorded.',
  },
  shareErrorNotFound: {
    fr: 'Ce partage est introuvable ou ne vous est pas accessible. Vérifiez le lien ou contactez la structure qui vous l’a transmis.',
    en: 'This share cannot be found or is not accessible to you. Check the link or contact the institution that sent it.',
  },
  shareErrorNotPending: {
    fr: 'Cette invitation n’est plus en attente. Actualisez le suivi avant de poursuivre.',
    en: 'This invitation is no longer pending. Refresh tracking before continuing.',
  },
  shareErrorPermission: {
    fr: 'Cet accès n’est pas autorisé. Merci de contacter un administrateur.',
    en: 'This access is not authorized. Please contact your administrator.',
  },
  shareErrorRevision: {
    fr: 'La politique a été modifiée par une autre opération. Relisez la version actuelle avant de modifier le partage. Votre brouillon ne sera pas enregistré automatiquement.',
    en: 'Another operation changed the policy. Reload the current version before editing the share. Your draft will not be saved automatically.',
  },
  shareErrorRevoked: {
    fr: 'Cet accès a été révoqué. Aucune donnée scientifique n’est affichée. Contactez la structure source pour toute nouvelle demande.',
    en: 'This access has been revoked. No scientific data is displayed. Contact the source institution for any new request.',
  },
  shareErrorSource: {
    fr: 'Les données partagées sont indisponibles auprès de la source. Réessayez ultérieurement ou contactez la structure source.',
    en: 'Shared data is unavailable at the source. Try again later or contact the source institution.',
  },
  shareErrorValidation: {
    fr: 'Vérifiez la boîte, le destinataire, les champs obligatoires, le mode et les dates, puis calculez l’aperçu avant de confirmer.',
    en: 'Check the box, recipient, required fields, mode and dates, then calculate the preview before confirming.',
  },
  shareFileImport: { fr: 'Import de fichier', en: 'File import' },
  shareFindBox: {
    fr: 'Rechercher une boîte de la structure active',
    en: 'Find a box in the active institution',
    ja: '現在の機関で容器を検索',
  },
  shareInstitution: { fr: 'Structure propriétaire', en: 'Owning institution' },
  shareInstitutionId: {
    fr: 'Identifiant portable de la structure',
    en: 'Institution portable identifier',
  },
  shareLegacyOrigin: {
    fr: 'Origine historique non classée',
    en: 'Unclassified historical origin',
  },
  shareNext: {
    fr: 'Suivant',
    en: 'Next',
    ja: '次へ',
  },
  shareNoBox: {
    fr: 'Aucune boîte accessible ne correspond à cette recherche. Vérifiez le code ou modifiez la recherche.',
    en: 'No accessible box matches this search. Check the code or change the search.',
    ja: '条件に一致する閲覧可能な容器がありません。容器コードを確認するか、検索条件を変更してください。',
  },
  shareNull: { fr: 'Inconnu (NULL)', en: 'Unknown (NULL)' },
  shareObservationTime: { fr: 'Temps du relevé', en: 'Record time' },
  shareObserver: { fr: 'Statut de l’observateur', en: 'Observer status' },
  shareObserverKnown: { fr: 'Observateur connu', en: 'Known observer' },
  shareObserverLegacy: {
    fr: 'Observateur historique non établi',
    en: 'Historical observer not established',
  },
  shareObserverNotRecorded: {
    fr: 'Observateur non enregistré',
    en: 'Observer not recorded',
  },
  shareOrigin: { fr: 'Origine du relevé', en: 'Record origin' },
  shareOutgoing: {
    fr: 'Envois',
    en: 'Sending',
    ja: '発送',
  },
  sharePolyps: { fr: 'Polypes', en: 'Polyps' },
  sharePrevious: {
    fr: 'Précédent',
    en: 'Previous',
    ja: '前へ',
  },
  shareSearch: {
    fr: 'Rechercher',
    en: 'Search',
    ja: '検索',
  },
  shareSpecies: {
    fr: 'Nom scientifique de l’espèce',
    en: 'Species scientific name',
  },
  shareStateActive: { fr: 'Accès actif', en: 'Access active' },
  shareStateExpired: { fr: 'Accès expiré', en: 'Access expired' },
  shareStateInvitationExpired: {
    fr: 'Invitation expirée',
    en: 'Invitation expired',
  },
  shareStatePending: {
    fr: 'Invitation en attente d’acceptation',
    en: 'Invitation awaiting acceptance',
  },
  shareStateRevoked: { fr: 'Accès révoqué', en: 'Access revoked' },
  shareStateUnavailable: { fr: 'Accès indisponible', en: 'Access unavailable' },
  shareStrain: { fr: 'Code de la souche', en: 'Strain code' },
  shareStrainId: {
    fr: 'Identité globale de la souche',
    en: 'Global strain identity',
  },
  shareStrobilae: { fr: 'Strobiles', en: 'Strobilae' },
  shareUndisclosed: { fr: 'Non divulgué', en: 'Undisclosed' },
  shareUnsupported: {
    fr: 'Ce champ ou cette version scientifique n’est pas pris en charge. Demandez une mise à jour de l’application avant de poursuivre.',
    en: 'This scientific field or version is not supported. Request an application update before continuing.',
  },
};
