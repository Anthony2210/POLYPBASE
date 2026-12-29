export const movements = {
  confirmMoveMessage: {
    fr: 'Le nouvel emplacement sera ajouté à l’historique de la boîte.',
    en: 'The new location will be added to the box history.',
    ja: '新しい設置場所は容器の履歴に記録されます。',
  },
  confirmMoveTitle: {
    fr: 'Déplacer cette boîte',
    en: 'Move this box',
    ja: 'この容器を移動',
  },
  locationPeriodChange: {
    fr: 'Changement de période',
    en: 'Period change',
    ja: '期間の切り替え',
  },
  locationPeriodChangeNote: {
    fr: 'Limite de période d’emplacement déduite de l’historique. Aucun déplacement enregistré à cet instant.',
    en: 'Location period boundary derived from history. No move recorded at this instant.',
    ja: '履歴から推定された設置期間の切り替わりです。この時点の移動記録はありません。',
  },
  moveDialogCurrent: {
    fr: 'actuel',
    en: 'current',
    ja: '現在',
  },
  moveDialogNewZone: {
    fr: 'Nouvel emplacement',
    en: 'New location',
    ja: '移動先の設置場所',
  },
  moveDialogNoHistory: {
    fr: 'Aucun historique d’emplacement pour cette boîte.',
    en: 'No location history for this box.',
    ja: 'この容器の設置場所の履歴はありません。',
  },
  moveDialogNote: {
    fr: 'Note',
    en: 'Note',
    ja: 'メモ',
  },
  moveDialogNotePlaceholder: {
    fr: 'Ex. changement de température, rangement, manipulation',
    en: 'For example, temperature change, storage, handling',
    ja: '例：水温の変更、配置換え、作業上の都合',
  },
  moveDialogTitle: {
    fr: 'Déplacer la boîte',
    en: 'Move box',
    ja: '容器を移動',
  },
  moveDialogUnknownEnd: {
    fr: 'date de fin inconnue',
    en: 'end date unknown',
    ja: '終了日不明',
  },
  moveForbidden: {
    fr: 'Ce compte ne peut pas déplacer de boîte. Merci de contacter un administrateur.',
    en: 'This account cannot move boxes. Please contact your administrator.',
    ja: 'このアカウントでは容器を移動できません。管理者に連絡してください。',
  },
  moveHistoryArrival: {
    fr: 'Arrivée',
    en: 'Arrival',
    ja: '到着',
  },
  moveHistoryDeparture: {
    fr: 'Départ',
    en: 'Departure',
    ja: '出発',
  },
  moveLocationChanged: {
    fr: 'L’emplacement de cette boîte a changé. Les informations ont été actualisées : vérifiez-les avant de relancer le déplacement.',
    en: 'This box location has changed. Its information has been refreshed: review it before moving the box again.',
    ja: 'この容器の設置場所が変更されました。情報が更新されたので、再度移動する前に内容を確認してください。',
  },
  movementAdminDesktopOnlyNote: {
    fr: 'Seul un administrateur sur ordinateur peut enregistrer cette correction. Votre saisie est conservée ; vous pouvez annuler.',
    en: 'Only an administrator on a computer can save this correction. Your entry is kept; you can cancel.',
    ja: 'この修正を保存できるのは、パソコンを使用する管理者のみです。入力内容は保持されています。キャンセルできます。',
  },
  movementAtPeriodBoundaryNote: {
    fr: 'Coïncide avec une limite de période d’emplacement.',
    en: 'Coincides with a location period boundary.',
    ja: '設置期間の切り替わりと一致しています。',
  },
  movementBeforeCreationError: {
    fr: 'Cette date est avant le premier relevé de la boîte.',
    en: 'This date is before the first record of the box.',
    ja: 'この日付は容器の最初の測定記録より前です。',
  },
  movementBoxInactiveError: {
    fr: 'La boîte n’était pas active à cette date.',
    en: 'The box was not active on this date.',
    ja: 'この日付には容器は稼働していませんでした。',
  },
  movementChronologyDatedError: {
    fr: 'Cette date dépasse le déplacement du {date} : un déplacement reste toujours entre le précédent et le suivant.',
    en: 'This date goes past the move on {date}: a move always stays between the previous and the next one.',
    ja: 'この日付は{date}の移動を越えています。移動は常に前後の移動の間に置かれます。',
  },
  movementCorrect: {
    fr: 'Corriger ce déplacement',
    en: 'Correct this movement',
    ja: 'この移動記録を修正',
  },
  movementCorrectionDaySummary: {
    fr: 'La boîte arrive dans {location} le {date}. La suite ne change pas.',
    en: 'The box arrives in {location} on {date}. What follows does not change.',
    ja: '容器は{date}に{location}に移ります。その後の履歴は変わりません。',
  },
  movementDate: {
    fr: 'Date et heure (Paris)',
    en: 'Date and time (Paris)',
    ja: '日時（パリ時間）',
  },
  movementDay: {
    fr: 'Date (Paris)',
    en: 'Date (Paris)',
    ja: '日付（パリ時間）',
  },
  movementDestination: {
    fr: 'Destination',
    en: 'Destination',
    ja: '移動先',
  },
  movementErrorChanged: {
    fr: 'Ce déplacement a été modifié. La fiche va être actualisée : vérifiez le résumé puis rouvrez la correction.',
    en: 'This movement has changed. The box will be refreshed: review the summary, then reopen the correction.',
    ja: 'この移動記録は変更されました。容器情報を更新するので、概要を確認してから修正画面を開き直してください。',
  },
  movementErrorChronology: {
    fr: 'Cette date n’est pas compatible avec la chronologie des déplacements et des emplacements.',
    en: 'This date is incompatible with the chronology of movements and locations.',
    ja: 'この日付は、移動や設置場所の履歴と前後関係が合いません。',
  },
  movementErrorConflict: {
    fr: 'La correction est incompatible avec l’état actuel de la boîte. Actualisez la fiche.',
    en: 'The correction conflicts with the current box state. Refresh the box details.',
    ja: '修正内容が容器の現在の状態と矛盾しています。容器情報を更新してください。',
  },
  movementErrorDateReadOnly: {
    fr: 'La date de ce déplacement est liée au cycle de vie et ne peut pas être corrigée.',
    en: 'The date of this movement is tied to its lifecycle and cannot be corrected.',
    ja: 'この移動日は容器の履歴と連動しているため、変更できません。',
  },
  movementErrorForbidden: {
    fr: 'Ce compte n’est pas autorisé à corriger ce déplacement. Merci de contacter un administrateur.',
    en: 'This account is not allowed to correct this movement. Please contact your administrator.',
    ja: 'このアカウントでは、この移動記録を修正できません。管理者にお問い合わせください。',
  },
  movementErrorFuture: {
    fr: 'Un déplacement enregistré ne peut pas être daté dans le futur.',
    en: 'A recorded movement cannot be dated in the future.',
    ja: '移動記録に未来の日付は指定できません。',
  },
  movementErrorMissingLink: {
    fr: 'Une période liée au déplacement manque. La date et la destination ne peuvent pas être corrigées.',
    en: 'A period linked to this movement is missing. Its date and destination cannot be corrected.',
    ja: 'この移動に関連する期間データが欠けているため、日付と移動先を修正できません。',
  },
  movementErrorNoChange: {
    fr: 'La correction ne change aucune information.',
    en: 'The correction does not change any information.',
    ja: '修正内容に変更がありません。',
  },
  movementErrorNotFound: {
    fr: 'Ce déplacement ou cette boîte n’est plus accessible.',
    en: 'This movement or box is no longer accessible.',
    ja: 'この移動記録または容器にはアクセスできなくなっています。',
  },
  movementErrorNotTerminal: {
    fr: 'La destination ne peut plus être corrigée : la boîte doit être active et ce déplacement doit correspondre à son emplacement actuel.',
    en: 'The destination can no longer be corrected: the box must be active and this movement must match its current location.',
    ja: '移動先は変更できません。変更するには、容器が有効で、この移動先が現在の設置場所と一致している必要があります。',
  },
  movementErrorOutsideWeek: {
    fr: 'La date doit rester dans la semaine du déplacement enregistré (du lundi au dimanche, Paris).',
    en: 'The date must stay within the week of the recorded movement (Monday to Sunday, Paris).',
    ja: '日付は記録された移動と同じ週（月曜～日曜、パリ時間）に収めてください。',
  },
  movementErrorOverlap: {
    fr: 'Une autre période d’emplacement chevauche les périodes concernées.',
    en: 'Another location period overlaps the affected periods.',
    ja: '対象期間が、別の設置期間と重なっています。',
  },
  movementErrorPeriodMismatch: {
    fr: 'Les périodes liées ne correspondent plus au déplacement. Vérifiez l’historique.',
    en: 'The linked periods no longer match this movement. Review the history.',
    ja: '移動記録と、紐づく設置期間が一致していません。履歴を確認してください。',
  },
  movementErrorProvenance: {
    fr: 'La provenance de ce déplacement n’est pas établie. Seule sa note peut être corrigée.',
    en: 'The provenance of this movement is not established. Only its note can be corrected.',
    ja: 'この移動の経緯は確認できません。修正できるのはメモのみです。',
  },
  movementErrorRefresh: {
    fr: 'Impossible d’actualiser la fiche. Réessayez avant toute nouvelle correction.',
    en: 'Unable to refresh the box details. Try again before making another correction.',
    ja: '容器情報を更新できませんでした。もう一度試してから修正してください。',
  },
  movementErrorSameZone: {
    fr: 'La destination doit être différente de la zone d’origine.',
    en: 'The destination must differ from the origin zone.',
    ja: '移動先は移動元と異なる設置場所を指定してください。',
  },
  movementErrorSave: {
    fr: 'Impossible d’enregistrer la correction. Vérifiez votre connexion et réessayez.',
    en: 'Unable to save the correction. Check your connection and try again.',
    ja: '修正を保存できません。接続を確認して、もう一度お試しください。',
  },
  movementErrorValidation: {
    fr: 'La correction est invalide. Vérifiez la date, la destination et la note.',
    en: 'The correction is invalid. Check the date, destination and note.',
    ja: '修正内容が無効です。日付、移動先、コメントを確認してください。',
  },
  movementErrorWeekConflict: {
    fr: 'Un autre déplacement ordinaire est déjà enregistré dans la semaine choisie (Europe/Paris).',
    en: 'Another ordinary movement is already recorded in the selected week (Europe/Paris).',
    ja: '選択した週（パリ時間）には、すでに別の通常移動が記録されています。',
  },
  movementEvent: {
    fr: 'Déplacement',
    en: 'Move',
    ja: '移動',
  },
  movementHistoricalEvidenceError: {
    fr: 'Cette correction toucherait un déplacement reconstitué à partir des données historiques.',
    en: 'This correction would touch a move reconstructed from historical data.',
    ja: 'この修正は、過去のデータから再構成された移動に影響します。',
  },
  movementKindInitialLocation: {
    fr: 'Premier emplacement (hors déplacement ordinaire)',
    en: 'Initial location (not an ordinary movement)',
    ja: '最初の設置場所（通常の移動ではありません）',
  },
  movementKindOrdinary: {
    fr: 'Déplacement',
    en: 'Movement',
    ja: '通常の移動',
  },
  movementKindQualification: {
    fr: 'Qualification (hors déplacement ordinaire)',
    en: 'Qualification (not an ordinary movement)',
    ja: '状態設定（通常の移動ではありません）',
  },
  movementKindReactivation: {
    fr: 'Réactivation (hors déplacement ordinaire)',
    en: 'Reactivation (not an ordinary movement)',
    ja: '再有効化（通常の移動ではありません）',
  },
  movementKindUnclassified: {
    fr: 'Provenance non établie',
    en: 'Provenance not established',
    ja: '移動の経緯を確認できません',
  },
  movementLegend: {
    fr: 'Déplacements',
    en: 'Movements',
    ja: '移動',
  },
  movementLifecycleBarrierError: {
    fr: 'Un arrêt ou une réactivation de la boîte se trouve entre l’ancienne et la nouvelle date.',
    en: 'A stop or reactivation of the box falls between the old and the new date.',
    ja: '元の日付と新しい日付の間に、容器の停止または再有効化があります。',
  },
  movementLifecycleUnprovenError: {
    fr: 'L’historique d’activité de la boîte n’est pas assez établi pour cette date.',
    en: 'The activity history of the box is not established well enough for this date.',
    ja: 'この日付について、容器の稼働履歴が十分に確定していません。',
  },
  movementNoOrigin: {
    fr: 'Non renseignée',
    en: 'Not recorded',
    ja: '未記録',
  },
  movementOrigin: {
    fr: 'Origine',
    en: 'Origin',
    ja: '移動元',
  },
  movementRefresh: {
    fr: 'Actualiser le résumé',
    en: 'Refresh summary',
    ja: '概要を更新',
  },
  movementRemovalAction: {
    fr: 'Supprimer le déplacement',
    en: 'Delete move',
    ja: '移動を削除',
  },
  movementRemovalCheckingNote: {
    fr: 'Le résultat de la suppression n’est pas encore connu. Vérification de la boîte…',
    en: 'The result of the deletion is not known yet. Checking the box…',
    ja: '削除の結果はまだわかりません。容器を確認しています…',
  },
  movementRemovalDestinationInactiveError: {
    fr: 'La boîte reviendrait dans {location}, qui n’est plus actif.',
    en: 'The box would go back to {location}, which is no longer active.',
    ja: '容器は{location}に戻ることになりますが、この設置場所は現在使われていません。',
  },
  movementRemovalDestinationInactiveUnnamedError: {
    fr: 'La boîte reviendrait dans un emplacement qui n’est plus actif.',
    en: 'The box would go back to a location that is no longer active.',
    ja: '容器は現在使われていない設置場所に戻ることになります。',
  },
  movementRemovalDone: {
    fr: 'Déplacement supprimé.',
    en: 'Move deleted.',
    ja: '移動を削除しました。',
  },
  movementRemovalForbidden: {
    fr: 'Seul un administrateur de la structure peut supprimer un déplacement. Merci de contacter un administrateur.',
    en: 'Only an administrator of the institution can delete a move. Please contact your administrator.',
    ja: '移動を削除できるのは機関の管理者のみです。管理者にお問い合わせください。',
  },
  movementRemovalHistoricalError: {
    fr: 'La semaine du {date} contient un déplacement reconstitué à partir des données historiques.',
    en: 'The week of {date} holds a move reconstructed from historical data.',
    ja: '{date}の週に、過去のデータから再構成された移動があります。',
  },
  movementRemovalHistoricalUndatedError: {
    fr: 'Un déplacement reconstitué à partir des données historiques touche cette période.',
    en: 'A move reconstructed from historical data touches this period.',
    ja: '過去のデータから再構成された移動がこの期間に関わっています。',
  },
  movementRemovalInvalidError: {
    fr: 'La demande de suppression n’est pas valide. Fermez cette fenêtre puis rouvrez-la.',
    en: 'The deletion request is not valid. Close this window and open it again.',
    ja: '削除の依頼が正しくありません。この画面を閉じてから開き直してください。',
  },
  movementRemovalKeptNote: {
    fr: 'Vos relevés sont conservés. La courbe de température sera recalculée.',
    en: 'Your records are kept. The temperature curve will be recalculated.',
    ja: '測定記録はそのまま残ります。水温グラフは再計算されます。',
  },
  movementRemovalKindDatedError: {
    fr: 'Le déplacement du {date} est enregistré comme « {kind} » : seuls les déplacements entre deux emplacements peuvent être supprimés.',
    en: 'The move on {date} is recorded as “{kind}”: only moves between two locations can be deleted.',
    ja: '{date}の移動は「{kind}」として記録されています。削除できるのは2つの設置場所間の移動のみです。',
  },
  movementRemovalKindError: {
    fr: 'Seuls les déplacements entre deux emplacements peuvent être supprimés.',
    en: 'Only moves between two locations can be deleted.',
    ja: '削除できるのは設置場所間の移動だけです。',
  },
  movementRemovalLastSummary: {
    fr: 'La boîte est de nouveau dans {location} aujourd’hui.',
    en: 'The box is back in {location} today.',
    ja: '容器は現在、再び{location}にあります。',
  },
  movementRemovalLifecycleBarrierError: {
    fr: 'Un changement d’état de la boîte du {date} se trouve dans la période concernée.',
    en: 'A change of box status on {date} falls within the period concerned.',
    ja: '{date}の容器の状態変更が対象期間内にあります。',
  },
  movementRemovalLifecycleBarrierUndatedError: {
    fr: 'Un changement d’état de la boîte se trouve dans la période concernée.',
    en: 'A change of box status falls within the period concerned.',
    ja: '容器の状態変更が対象期間内にあります。',
  },
  movementRemovalLifecycleUnprovenError: {
    fr: 'L’historique d’activité de la boîte n’est pas assez établi pour supprimer ce déplacement.',
    en: 'The activity history of the box is not established well enough to delete this move.',
    ja: '容器の稼働履歴が十分に確定していないため、この移動は削除できません。',
  },
  movementRemovalLocationHiddenError: {
    fr: 'Un des emplacements concernés appartient à une autre structure.',
    en: 'One of the locations concerned belongs to another institution.',
    ja: '関係する設置場所の一つが別の機関に属しています。',
  },
  movementRemovalMiddleSummary: {
    fr: 'La boîte reste dans {location} jusqu’au {date}, puis va dans {next}.',
    en: 'The box stays in {location} until {date}, then goes to {next}.',
    ja: '容器は{date}まで{location}にあり、その後{next}に移ります。',
  },
  movementRemovalMovementBarrierError: {
    fr: 'Le déplacement du {date} empêche d’établir la fin de la période concernée.',
    en: 'The move on {date} prevents establishing the end of the period concerned.',
    ja: '{date}の移動があるため、対象期間の終了を確定できません。',
  },
  movementRemovalMovementKindBarrierError: {
    fr: 'Le déplacement du {date}, enregistré comme « {kind} », empêche d’établir la fin de la période concernée.',
    en: 'The move on {date}, recorded as “{kind}”, prevents establishing the end of the period concerned.',
    ja: '{date}の移動（「{kind}」として記録）があるため、対象期間の終了を確定できません。',
  },
  movementRemovalPairKindError: {
    fr: 'Le déplacement du {date}, enregistré comme « {kind} », ramènerait la boîte au même emplacement, mais il ne peut pas être supprimé.',
    en: 'The move on {date}, recorded as “{kind}”, would bring the box back to the same location, but it cannot be deleted.',
    ja: '{date}の移動（「{kind}」として記録）は容器を同じ設置場所に戻しますが、削除できません。',
  },
  movementRemovalPairSummary: {
    fr: 'Sans ce déplacement, le retour du {date} n’a plus de sens. Les deux sont supprimés ensemble.',
    en: 'Without this move, the return on {date} no longer makes sense. Both are deleted together.',
    ja: 'この移動がなければ、{date}の戻りの移動は意味を持ちません。2件とも一緒に削除されます。',
  },
  movementRemovalReactivationBarrierError: {
    fr: 'La réactivation du {date} se trouve dans la période concernée.',
    en: 'The reactivation on {date} falls within the period concerned.',
    ja: '{date}の再有効化が対象期間内にあります。',
  },
  movementRemovalReason: {
    fr: 'Motif (facultatif)',
    en: 'Reason (optional)',
    ja: '理由（任意）',
  },
  movementRemovalReferenceDatedError: {
    fr: 'L’événement du {date} fait référence à une période d’emplacement qui serait supprimée.',
    en: 'The event on {date} refers to a location period that would be deleted.',
    ja: '{date}のイベントが、削除される設置期間を参照しています。',
  },
  movementRemovalReferenceError: {
    fr: 'Un événement de l’historique fait référence à une période d’emplacement qui serait supprimée.',
    en: 'An event in the history refers to a location period that would be deleted.',
    ja: '履歴のイベントが、削除される設置期間を参照しています。',
  },
  movementRemovalRefusedTitle: {
    fr: 'Ce déplacement ne peut pas être supprimé',
    en: 'This move cannot be deleted',
    ja: 'この移動は削除できません',
  },
  movementRemovalStaleError: {
    fr: 'L’historique de cette boîte a changé depuis l’ouverture. Rechargez pour voir l’état actuel.',
    en: 'The history of this box changed since this window opened. Reload to see the current state.',
    ja: 'この画面を開いた後に容器の履歴が変わりました。再読み込みして現在の状態を確認してください。',
  },
  movementRemovalStopBarrierError: {
    fr: 'La fin du suivi du {date} se trouve dans la période concernée.',
    en: 'The tracking end on {date} falls within the period concerned.',
    ja: '{date}の管理終了が対象期間内にあります。',
  },
  movementRemovalStopSummary: {
    fr: 'La boîte reste dans {location} jusqu’à son arrêt du {date}.',
    en: 'The box stays in {location} until it was stopped on {date}.',
    ja: '容器は{date}の停止まで{location}にあります。',
  },
  movementRemovalSubmitMany: {
    fr: 'Supprimer les {count} déplacements',
    en: 'Delete {count} moves',
    ja: '{count}件の移動を削除',
  },
  movementRemovalTitle: {
    fr: 'Supprimer le déplacement du {date} ?',
    en: 'Delete the move of {date}?',
    ja: '{date}の移動を削除しますか？',
  },
  movementRemovalUnknownNote: {
    fr: 'Le résultat de la suppression n’est pas encore connu. Réessayez : la même demande sera renvoyée.',
    en: 'The result of the deletion is not known yet. Try again: the same request will be sent again.',
    ja: '削除の結果はまだわかりません。もう一度お試しください。同じ要求がもう一度送信されます。',
  },
  movementRemovalUnprovenDatedError: {
    fr: 'Les périodes d’emplacement autour du déplacement du {date} ne sont pas établies avec certitude.',
    en: 'The location periods around the move on {date} are not established with certainty.',
    ja: '{date}の移動前後の設置期間が確定していません。',
  },
  movementRemovalUnprovenError: {
    fr: 'Les périodes d’emplacement autour de ce déplacement ne sont pas établies avec certitude.',
    en: 'The location periods around this move are not established with certainty.',
    ja: 'この移動前後の設置期間が確定していません。',
  },
  movementReview: {
    fr: 'Revenir au résumé pour vérifier',
    en: 'Return to the summary to review',
    ja: '概要に戻って確認',
  },
  movementReviewReopen: {
    fr: 'Les informations ont changé. Fermez cet éditeur, vérifiez le résumé actualisé puis rouvrez la correction.',
    en: 'The information has changed. Close this editor, review the updated summary, then reopen the correction.',
    ja: '情報が変更されました。この画面を閉じて更新後の概要を確認し、修正画面を開き直してください。',
  },
  movementSameWeekError: {
    fr: 'Cette date est dans la même semaine que le déplacement : corrigez-la avec l’heure.',
    en: 'This date is in the same week as the move: correct it with the time.',
    ja: 'この日付は移動と同じ週です。時刻と合わせて修正してください。',
  },
  movementSave: {
    fr: 'Enregistrer la correction',
    en: 'Save correction',
    ja: '修正内容を保存',
  },
  movementSaved: {
    fr: 'Correction enregistrée.',
    en: 'Correction saved.',
    ja: '修正内容を保存しました',
  },
  movementTime: {
    fr: 'Heure (Paris)',
    en: 'Time (Paris)',
    ja: '時刻（パリ時間）',
  },
  movementTimeAmbiguous: {
    fr: 'Cette heure correspond à deux instants à Paris lors du passage à l’heure d’hiver. Choisissez une heure non ambiguë.',
    en: 'This time corresponds to two instants in Paris when daylight saving time ends. Choose an unambiguous time.',
    ja: '冬時間への切り替えにより、パリではこの時刻が2回あります。別の時刻を選んでください。',
  },
  movementTimeGap: {
    fr: 'Cette heure n’existe pas à Paris lors du passage à l’heure d’été. Choisissez une autre heure.',
    en: 'This time does not exist in Paris when daylight saving time starts. Choose another time.',
    ja: '夏時間への切り替え時、この時刻はパリでは存在しません。別の時刻を選択してください。',
  },
  movementTimeInvalid: {
    fr: 'Saisissez une date et une heure valides.',
    en: 'Enter a valid date and time.',
    ja: '有効な日付と時刻を入力してください。',
  },
  movementTimeOutsideWeek: {
    fr: 'Choisissez une heure dans la même semaine (du lundi au dimanche, Paris) que le déplacement enregistré.',
    en: 'Choose a time within the same week (Monday to Sunday, Paris) as the recorded movement.',
    ja: '記録された移動と同じ週（月曜～日曜、パリ時間）内の日時を選択してください。',
  },
  movementTimelineChangeRemoved: {
    fr: 'Changement du {date}, supprimé',
    en: 'Change on {date}, removed',
    ja: '{date}の変更（削除）',
  },
  movementWeekConflictDatedError: {
    fr: 'La semaine du {date} contient déjà un autre déplacement.',
    en: 'The week of {date} already holds another move.',
    ja: '{date}の週にはすでに別の移動があります。',
  },
  movementWeekForbiddenError: {
    fr: 'Seul un administrateur peut placer un déplacement dans une autre semaine. Merci de contacter un administrateur.',
    en: 'Only an administrator can place a move in another week. Please contact your administrator.',
    ja: '移動を別の週に変更できるのは管理者のみです。管理者にお問い合わせください。',
  },
};
