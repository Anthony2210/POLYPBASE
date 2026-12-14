export const sharing = {
  shareAbsent: {
    fr: 'Absent de la source',
    en: 'Absent from source',
    ja: 'ソースに存在しない',
  },
  shareBlank: {
    fr: 'Vide',
    en: 'Blank',
    ja: '空欄',
  },
  shareBoxCode: {
    fr: 'Code de la boîte',
    en: 'Box code',
    ja: '容器コード',
  },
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
    ja: '選択内容により、追加情報が開示されます。確認することで、この開示を明示的に許可します。',
  },
  shareConfirmRecapture: {
    fr: 'Une nouvelle capture de la source actuelle sera créée pour cette révision. Les captures précédentes ne seront pas réécrites.',
    en: 'A new capture of the current source will be created for this revision. Earlier captures will not be rewritten.',
    ja: 'この改訂では、現在のソースから新しいスナップショットが作成されます。以前のスナップショットは書き換えられません。',
  },
  shareDirectEntry: {
    fr: 'Saisie directe',
    en: 'Direct entry',
    ja: '直接入力',
  },
  shareEphyrae: {
    fr: 'Éphyrules',
    en: 'Ephyrae',
    ja: 'エフィラ',
  },
  shareErrorBox: {
    fr: 'Cette boîte ne peut pas être partagée : elle est indisponible, fusionnée ou hors de la structure active. Vérifiez la boîte auprès d’un administrateur.',
    en: 'This box cannot be shared: it is unavailable, merged or outside the active institution. Check the box with an administrator.',
    ja: 'この容器は共有できません。利用不可、統合済み、または現在の機関の対象外です。管理者に確認してください。',
  },
  shareErrorChanged: {
    fr: 'Les données ou la politique ont changé pendant la lecture. Actualisez l’aperçu ou la page avant de poursuivre.',
    en: 'The data or policy changed during the read. Refresh the preview or page before continuing.',
    ja: '読み取り中にデータまたはポリシーが変更されました。続行する前にプレビューまたはページを更新してください。',
  },
  shareErrorConfiguration: {
    fr: 'Le partage n’est pas encore configuré : les limites de validité doivent être définies côté serveur. La création, la prolongation et la régénération restent indisponibles. Les partages existants restent consultables selon vos droits.',
    en: 'Sharing is not configured yet: lifetime limits must be set on the server. Creation, extension and regeneration remain unavailable. Existing shares can still be inspected according to your permissions.',
    ja: '共有はまだ設定されていません。有効期間の上限をサーバーで設定する必要があります。作成、延長、再生成は利用できません。既存の共有は権限に応じて確認できます。',
  },
  shareErrorDates: {
    fr: 'Saisissez des dates futures en UTC, dans les limites indiquées. L’invitation doit expirer au plus tard à la fin de l’accès. Un accès avec invitation en attente ne peut pas finir avant celle-ci.',
    en: 'Enter future UTC dates within the indicated limits. The invitation must expire no later than access. Access with a pending invitation cannot end before that invitation.',
    ja: '指定された上限内で、未来のUTC日時を入力してください。招待の有効期限はアクセスの終了時刻以前である必要があります。招待の承諾待ちのアクセスは、招待の有効期限より前に終了できません。',
  },
  shareErrorDelivery: {
    fr: 'L’envoi des invitations est désactivé côté serveur. Contactez un administrateur avant de créer ou régénérer une invitation.',
    en: 'Invitation delivery is disabled on the server. Contact an administrator before creating or regenerating an invitation.',
    ja: 'サーバーで招待の送信が無効になっています。招待を作成または再生成する前に、管理者にお問い合わせください。',
  },
  shareErrorDisclosure: {
    fr: 'Cette sélection n’est pas valide. Vérifiez les champs obligatoires et leurs dépendances, puis recalculez l’aperçu.',
    en: 'This selection is invalid. Check required fields and their dependencies, then recalculate the preview.',
    ja: 'この選択内容は無効です。必須項目とその依存関係を確認してから、プレビューを再計算してください。',
  },
  shareErrorEmail: {
    fr: 'Saisissez une adresse e-mail valide pour le destinataire.',
    en: 'Enter a valid recipient email address.',
    ja: '受信者の有効なメールアドレスを入力してください。',
  },
  shareErrorExists: {
    fr: 'Un partage non révoqué existe déjà pour cette boîte et cette adresse. Retrouvez-le dans les envois pour le modifier.',
    en: 'A non-revoked share already exists for this box and email address. Find it in outgoing shares to edit it.',
    ja: 'この容器とメールアドレスには、取り消されていない共有がすでにあります。送信済みの共有から該当の共有を探して編集してください。',
  },
  shareErrorExpired: {
    fr: 'Cet accès a expiré. Contactez la structure source pour demander sa prolongation.',
    en: 'This access has expired. Contact the source institution to request an extension.',
    ja: 'このアクセスの有効期限は切れています。延長を申請するには、共有元の機関にお問い合わせください。',
  },
  shareErrorFrozen: {
    fr: 'La capture figée n’est pas disponible dans cet environnement. Choisissez les données actualisées, ou contactez un administrateur pour faire configurer la capture.',
    en: 'Frozen capture is unavailable in this environment. Choose live data, or contact an administrator to configure captures.',
    ja: 'この環境では固定スナップショットを利用できません。最新データを選択するか、スナップショットを設定するため管理者にお問い合わせください。',
  },
  shareErrorInvitation: {
    fr: 'Cette invitation est indisponible : le lien peut être invalide, remplacé, déjà accepté ou révoqué. Consultez vos partages reçus ou demandez un nouveau lien à la structure source.',
    en: 'This invitation is unavailable: the link may be invalid, replaced, already accepted or revoked. Check your received shares or request a new link from the source institution.',
    ja: 'この招待は利用できません。リンクが無効、差し替え済み、承諾済み、または取り消し済みの可能性があります。受信した共有を確認するか、共有元の機関に新しいリンクを依頼してください。',
  },
  shareErrorInvitationExpired: {
    fr: 'L’invitation a expiré. Demandez un nouveau lien à la structure source.',
    en: 'The invitation has expired. Request a new link from the source institution.',
    ja: '招待の有効期限が切れています。共有元の機関に新しいリンクを依頼してください。',
  },
  shareErrorMismatch: {
    fr: 'Cette invitation ne correspond pas au compte connecté. Déconnectez-vous, puis rouvrez le lien original avec le compte destinataire. Merci de contacter un administrateur en cas de difficulté.',
    en: 'This invitation does not match the signed-in account. Sign out, then reopen the original link with the recipient account. Please contact your administrator if you need help.',
    ja: 'この招待はログイン中のアカウントに紐づいていません。ログアウトし、受信者のアカウントで元のリンクを開き直してください。お困りの場合は管理者にお問い合わせください。',
  },
  shareErrorNetwork: {
    fr: 'La réponse du serveur n’a pas pu être confirmée. Vérifiez la connexion et actualisez le suivi avant de renouveler une action. Une écriture peut déjà avoir été enregistrée.',
    en: 'The server response could not be confirmed. Check the connection and refresh tracking before repeating an action. A write may already have been recorded.',
    ja: 'サーバーからの応答を確認できませんでした。操作を繰り返す前に接続を確認し、追跡情報を更新してください。書き込みがすでに記録されている可能性があります。',
  },
  shareErrorNotFound: {
    fr: 'Ce partage est introuvable ou ne vous est pas accessible. Vérifiez le lien ou contactez la structure qui vous l’a transmis.',
    en: 'This share cannot be found or is not accessible to you. Check the link or contact the institution that sent it.',
    ja: 'この共有は見つからないか、アクセス権がありません。リンクを確認するか、共有を送信した機関にお問い合わせください。',
  },
  shareErrorNotPending: {
    fr: 'Cette invitation n’est plus en attente. Actualisez le suivi avant de poursuivre.',
    en: 'This invitation is no longer pending. Refresh tracking before continuing.',
    ja: 'この招待は承諾待ちではなくなりました。続行する前に追跡情報を更新してください。',
  },
  shareErrorPermission: {
    fr: 'Cet accès n’est pas autorisé. Merci de contacter un administrateur.',
    en: 'This access is not authorized. Please contact your administrator.',
    ja: 'このアクセスは許可されていません。管理者にお問い合わせください。',
  },
  shareErrorRevision: {
    fr: 'La politique a été modifiée par une autre opération. Relisez la version actuelle avant de modifier le partage. Votre brouillon ne sera pas enregistré automatiquement.',
    en: 'Another operation changed the policy. Reload the current version before editing the share. Your draft will not be saved automatically.',
    ja: '別の操作によってポリシーが変更されました。共有を編集する前に、現在のバージョンを再読み込みしてください。下書きは自動保存されません。',
  },
  shareErrorRevoked: {
    fr: 'Cet accès a été révoqué. Aucune donnée scientifique n’est affichée. Contactez la structure source pour toute nouvelle demande.',
    en: 'This access has been revoked. No scientific data is displayed. Contact the source institution for any new request.',
    ja: 'このアクセスは取り消されました。科学データは表示されません。新たに申請する場合は、共有元の機関にお問い合わせください。',
  },
  shareErrorSource: {
    fr: 'Les données partagées sont indisponibles auprès de la source. Réessayez ultérieurement ou contactez la structure source.',
    en: 'Shared data is unavailable at the source. Try again later or contact the source institution.',
    ja: '共有元でデータを利用できません。後でもう一度お試しいただくか、共有元の機関にお問い合わせください。',
  },
  shareErrorValidation: {
    fr: 'Vérifiez la boîte, le destinataire, les champs obligatoires, le mode et les dates, puis calculez l’aperçu avant de confirmer.',
    en: 'Check the box, recipient, required fields, mode and dates, then calculate the preview before confirming.',
    ja: '容器、受信者、必須項目、モード、日付を確認し、確定する前にプレビューを計算してください。',
  },
  shareFileImport: {
    fr: 'Import de fichier',
    en: 'File import',
    ja: 'ファイルのインポート',
  },
  shareFindBox: {
    fr: 'Rechercher une boîte de la structure active',
    en: 'Find a box in the active institution',
    ja: '現在の機関の容器を検索',
  },
  shareInstitution: {
    fr: 'Structure propriétaire',
    en: 'Owning institution',
    ja: '所有機関',
  },
  shareInstitutionId: {
    fr: 'Identifiant portable de la structure',
    en: 'Institution portable identifier',
    ja: '機関のポータブル識別子',
  },
  shareLegacyOrigin: {
    fr: 'Origine historique non classée',
    en: 'Unclassified historical origin',
    ja: '分類されていない過去の由来',
  },
  shareNoBox: {
    fr: 'Aucune boîte accessible ne correspond à cette recherche. Vérifiez le code ou modifiez la recherche.',
    en: 'No accessible box matches this search. Check the code or change the search.',
    ja: '条件に一致する閲覧可能な容器がありません。容器コードを確認するか、検索条件を変更してください。',
  },
  shareNull: {
    fr: 'Inconnu (NULL)',
    en: 'Unknown (NULL)',
    ja: '不明（NULL）',
  },
  shareObservationTime: {
    fr: 'Temps du relevé',
    en: 'Record time',
    ja: '記録時刻',
  },
  shareObserver: {
    fr: 'Statut de l’observateur',
    en: 'Observer status',
    ja: '観察者の状態',
  },
  shareObserverKnown: {
    fr: 'Observateur connu',
    en: 'Known observer',
    ja: '観察者確認済み',
  },
  shareObserverLegacy: {
    fr: 'Observateur historique non établi',
    en: 'Historical observer not established',
    ja: '過去の観察者は特定されていません',
  },
  shareObserverNotRecorded: {
    fr: 'Observateur non enregistré',
    en: 'Observer not recorded',
    ja: '観察者未記録',
  },
  shareOrigin: {
    fr: 'Origine du relevé',
    en: 'Record origin',
    ja: '記録の由来',
  },
  shareOutgoing: {
    fr: 'Envois',
    en: 'Sending',
    ja: '発送',
  },
  sharePolyps: {
    fr: 'Polypes',
    en: 'Polyps',
    ja: 'ポリプ',
  },
  shareSpecies: {
    fr: 'Nom scientifique de l’espèce',
    en: 'Species scientific name',
    ja: '種の学名',
  },
  shareStateActive: {
    fr: 'Accès actif',
    en: 'Access active',
    ja: 'アクセス有効',
  },
  shareStateExpired: {
    fr: 'Accès expiré',
    en: 'Access expired',
    ja: 'アクセス期限切れ',
  },
  shareStateInvitationExpired: {
    fr: 'Invitation expirée',
    en: 'Invitation expired',
    ja: '招待期限切れ',
  },
  shareStatePending: {
    fr: 'Invitation en attente d’acceptation',
    en: 'Invitation awaiting acceptance',
    ja: '招待の承諾待ち',
  },
  shareStateRevoked: {
    fr: 'Accès révoqué',
    en: 'Access revoked',
    ja: 'アクセス取り消し済み',
  },
  shareStateUnavailable: {
    fr: 'Accès indisponible',
    en: 'Access unavailable',
    ja: 'アクセス利用不可',
  },
  shareStrain: {
    fr: 'Code de la souche',
    en: 'Strain code',
    ja: '系統コード',
  },
  shareStrainId: {
    fr: 'Identité globale de la souche',
    en: 'Global strain identity',
    ja: '系統のグローバル識別子',
  },
  shareStrobilae: {
    fr: 'Strobiles',
    en: 'Strobilae',
    ja: 'ストロビラ',
  },
  shareUndisclosed: {
    fr: 'Non divulgué',
    en: 'Undisclosed',
    ja: '非公開',
  },
  shareUnsupported: {
    fr: 'Ce champ ou cette version scientifique n’est pas pris en charge. Demandez une mise à jour de l’application avant de poursuivre.',
    en: 'This scientific field or version is not supported. Request an application update before continuing.',
    ja: 'この科学データ項目またはバージョンはサポートされていません。続行する前にアプリケーションの更新を依頼してください。',
  },
};
