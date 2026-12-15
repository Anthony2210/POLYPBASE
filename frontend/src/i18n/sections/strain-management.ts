export const strainManagement = {
  speciesStrainAcquisition: {
    fr: 'Acquisition',
    en: 'Acquisition',
    ja: '入手方法',
  },
  speciesStrainAcquisitionVia: {
    fr: ', via {acquisition}',
    en: ', via {acquisition}',
    ja: '（入手方法：{acquisition}）',
  },
  speciesStrainActiveBoxes: {
    fr: 'Boîtes actives',
    en: 'Active boxes',
    ja: '有効な容器数 / 総数',
  },
  speciesStrainAddBox: {
    fr: 'Ajouter une boîte',
    en: 'Add a box',
    ja: '容器を追加',
  },
  speciesStrainBoxColumn: { fr: 'Boîte', en: 'Box', ja: '容器' },
  speciesStrainBoxesLoading: {
    fr: 'Chargement des boîtes…',
    en: 'Loading boxes…',
    ja: '容器を読み込み中…',
  },
  speciesStrainCodePrefix: {
    fr: 'Début du code',
    en: 'Code prefix',
    ja: 'コードの接頭辞',
  },
  speciesStrainConflict: {
    fr: 'Un autre enregistrement était en cours. Aucune souche n’a été créée, vous pouvez réessayer.',
    en: 'Another record was in progress. No strain was created; you can try again.',
    ja: '別の登録処理が進行中だったため、系統は登録されませんでした。もう一度お試しください。',
  },
  speciesStrainCreateError: {
    fr: 'La souche n’a pas pu être créée.',
    en: 'The strain could not be created.',
    ja: '系統を登録できませんでした。',
  },
  speciesStrainCreateSubmit: {
    fr: 'Créer la souche',
    en: 'Create strain',
    ja: '系統を登録',
  },
  speciesStrainCreated: {
    fr: 'Souche créée. Code attribué : {code}',
    en: 'Strain created. Assigned code: {code}',
    ja: '系統を登録しました。割り当てられたコード：{code}',
  },
  speciesStrainEdit: {
    fr: 'Modifier la souche',
    en: 'Edit strain',
    ja: '系統を編集',
  },
  speciesStrainEditError: {
    fr: 'La souche n’a pas pu être modifiée.',
    en: 'The strain could not be updated.',
    ja: '系統を更新できませんでした。',
  },
  speciesStrainEditInvalidDate: {
    fr: 'Indiquez une date valide.',
    en: 'Enter a valid date.',
    ja: '有効な日付を入力してください。',
  },
  speciesStrainEditNotFound: {
    fr: 'Cette souche n’est plus disponible dans cette structure.',
    en: 'This strain is no longer available in this institution.',
    ja: 'この系統はこの機関では利用できなくなりました。',
  },
  speciesStrainEditStale: {
    fr: 'Cette souche a été modifiée ailleurs. Rechargez la page avant de réessayer.',
    en: 'This strain was updated elsewhere. Reload the page before trying again.',
    ja: 'この系統は他の場所で更新されました。ページを再読み込みしてからもう一度お試しください。',
  },
  speciesStrainLatitude: {
    fr: 'Latitude GPS',
    en: 'GPS latitude',
    ja: 'GPS緯度',
  },
  speciesStrainLocation: {
    fr: 'Lieu de collecte',
    en: 'Collection location',
    ja: '採集地',
  },
  speciesStrainLocationChoose: {
    fr: 'Choisir un lieu',
    en: 'Choose a location',
    ja: '採集地を選択',
  },
  speciesStrainLocationCode: {
    fr: 'Code du lieu (3 lettres)',
    en: 'Location code (3 letters)',
    ja: '採集地コード（英字3文字）',
  },
  speciesStrainLocationCodeInvalid: {
    fr: 'Le code du lieu doit contenir exactement trois lettres, de A à Z.',
    en: 'The location code must be exactly three letters, A to Z.',
    ja: '採集地コードはAからZまでの英字3文字で入力してください。',
  },
  speciesStrainLocationCodeTaken: {
    fr: 'Ce code est déjà utilisé dans cette structure par le lieu {name}.',
    en: 'This code is already used in this institution by {name}.',
    ja: 'この機関では、{name}という採集地にこのコードがすでに使用されています。',
  },
  speciesStrainLocationCodeUnusable: {
    fr: 'Le code de ce lieu n’a pas le format à trois lettres requis. Choisissez un autre lieu.',
    en: 'This location code does not have the required three-letter format. Choose another location.',
    ja: 'この採集地のコードは英字3文字の形式ではありません。別の採集地を選択してください。',
  },
  speciesStrainLocationExisting: {
    fr: 'Lieu existant',
    en: 'Existing location',
    ja: '既存の採集地',
  },
  speciesStrainLocationHint: {
    fr: 'Lieu géographique où les polypes d’origine ont été collectés. Son code reste le même pour toutes les espèces.',
    en: 'Geographical location where the original polyps were collected. Its code stays the same for every species.',
    ja: 'ポリプを採集した地理的な場所です。このコードはすべての種で共通して使用されます。',
  },
  speciesStrainLocationName: {
    fr: 'Nom du lieu',
    en: 'Location name',
    ja: '採集地名',
  },
  speciesStrainLocationNameRequired: {
    fr: 'Indiquez le nom du lieu.',
    en: 'Enter the location name.',
    ja: '採集地名を入力してください。',
  },
  speciesStrainLocationNameTaken: {
    fr: 'Ce lieu est déjà enregistré dans cette structure avec le code {code}.',
    en: 'This location is already recorded in this institution with code {code}.',
    ja: 'この採集地は、コード{code}でこの機関にすでに登録されています。',
  },
  speciesStrainLocationNameTooLong: {
    fr: 'Le nom du lieu ne peut pas dépasser 150 caractères.',
    en: 'The location name cannot exceed 150 characters.',
    ja: '採集地名は150文字以内で入力してください。',
  },
  speciesStrainLocationNew: {
    fr: 'Nouveau lieu',
    en: 'New location',
    ja: '新しい採集地',
  },
  speciesStrainLocationNotFound: {
    fr: 'Ce lieu de collecte n’est plus disponible. La liste a été rechargée.',
    en: 'This collection location is no longer available. The list was reloaded.',
    ja: 'この採集地は利用できなくなりました。一覧を再読み込みしました。',
  },
  speciesStrainLocationsError: {
    fr: 'Impossible de charger les lieux de collecte.',
    en: 'Collection locations could not be loaded.',
    ja: '採集地を読み込めませんでした。',
  },
  speciesStrainLongitude: {
    fr: 'Longitude GPS',
    en: 'GPS longitude',
    ja: 'GPS経度',
  },
  speciesStrainNew: {
    fr: 'Ajouter une souche',
    en: 'Add a strain',
    ja: '系統を追加',
  },

  speciesStrainNoLocations: {
    fr: 'Aucun lieu de collecte n’est encore enregistré dans cette structure.',
    en: 'No collection location is recorded in this institution yet.',
    ja: 'この機関には採集地がまだ登録されていません。',
  },
  speciesStrainNoMeasurement: {
    fr: 'Aucun relevé',
    en: 'No record',
    ja: '記録なし',
  },
  speciesStrainNoProvenance: {
    fr: 'non renseignée',
    en: 'not recorded',
    ja: '未記録',
  },
  speciesStrainNumberAutomatic: {
    fr: 'Le numéro de souche est attribué automatiquement à la création.',
    en: 'The strain number is allocated automatically on creation.',
    ja: '系統番号は登録時に自動で割り当てられます。',
  },
  speciesStrainNumberUnavailable: {
    fr: 'Aucun numéro de souche n’est disponible pour ce lieu. Une vérification est nécessaire.',
    en: 'No strain number is available for this location. A review is required.',
    ja: 'この採集地で割り当て可能な系統番号がありません。確認が必要です。',
  },
  speciesStrainOriginDate: {
    fr: 'Date d’origine',
    en: 'Origin date',
    ja: '由来の日付',
  },
  speciesStrainOriginDonation: { fr: 'Don', en: 'Donation', ja: '寄贈' },
  speciesStrainOriginExchange: {
    fr: 'Échange',
    en: 'Exchange',
    ja: '交換',
  },
  speciesStrainOriginFieldCollection: {
    fr: 'Collecte sur le terrain',
    en: 'Field collection',
    ja: '野外採集',
  },

  speciesStrainOriginReproduction: {
    fr: 'Reproduction',
    en: 'Reproduction',
    ja: '繁殖',
  },
  speciesStrainOriginType: {
    fr: 'Origine d’acquisition',
    en: 'Acquisition origin',
    ja: '入手元',
  },
  speciesStrainOriginUnknown: {
    fr: 'Origine inconnue',
    en: 'Unknown origin',
    ja: '由来不明',
  },
  speciesStrainProvenance: {
    fr: 'Provenance',
    en: 'Provenance',
    ja: '由来',
  },
  speciesStrainRequestConflict: {
    fr: 'Cette demande a déjà été envoyée avec d’autres informations. Fermez cette fenêtre pour créer une nouvelle souche.',
    en: 'This request was already sent with different details. Close this window to create a new strain.',
    ja: 'このリクエストは別の内容ですでに送信されています。新しい系統を登録するには、この画面を閉じてください。',
  },
  speciesStrainSpeciesCodeMissing: {
    fr: 'Cette espèce n’a pas de code dans cette structure. Aucune souche ne peut être créée.',
    en: 'This species has no code in this institution. No strain can be created.',
    ja: 'この機関では種コードが未割り当てのため、系統を登録できません。',
  },
  speciesStrainSpeciesCodeUnusable: {
    fr: 'Le code de cette espèce n’a pas le format à trois lettres requis. Aucune souche ne peut être créée.',
    en: 'This species code does not have the required three-letter format. No strain can be created.',
    ja: '種コードが英字3文字ではないため、系統を登録できません。',
  },
  speciesStrainTechnique: {
    fr: 'Technique',
    en: 'Technique',
    ja: '手法',
  },
  speciesStrainUseLocation: {
    fr: 'Utiliser ce lieu',
    en: 'Use this location',
    ja: 'この採集地を使用',
  },
  strainAcquisitionDonation: {
    fr: 'Don d’une autre structure',
    en: 'Donation from another institution',
    ja: '他機関からの提供',
  },
  strainAcquisitionFertilizationCaptive: {
    fr: 'Fécondation artificielle depuis des individus captifs',
    en: 'Artificial fertilization from captive individuals',
    ja: '飼育個体を用いた人工受精',
  },
  strainAcquisitionFertilizationWild: {
    fr: 'Fécondation artificielle depuis des individus sauvages',
    en: 'Artificial fertilization from wild individuals',
    ja: '野生個体を用いた人工受精',
  },
  strainAcquisitionFieldCollection: {
    fr: 'Prélèvement dans le milieu naturel',
    en: 'Collection from the wild',
    ja: '野外での採集',
  },
  strainAcquisitionNone: {
    fr: 'Non renseigné',
    en: 'Not recorded',
    ja: '未記録',
  },
  strainAcquisitionType: {
    fr: 'Type d’acquisition',
    en: 'Acquisition type',
    ja: '入手方法',
  },
  strainCountryAlreadyCoded: {
    fr: 'Ce pays a déjà le code {code} dans cette structure. Le formulaire a été actualisé.',
    en: 'This country already has code {code} in this institution. The form was refreshed.',
    ja: 'この機関では、この国にコード {code} がすでに割り当てられています。フォームを更新しました。',
  },
  strainCountryChoose: {
    fr: 'Choisir un pays',
    en: 'Choose a country',
    ja: '国を選択',
  },
  strainCountryCodeInvalid: {
    fr: 'Le code doit contenir exactement trois lettres, de A à Z.',
    en: 'The code must contain exactly three letters, A to Z.',
    ja: 'A～Zの英字3文字を入力してください。',
  },
  strainCountryCodeLabel: {
    fr: 'Code du pays (3 lettres)',
    en: 'Country code (3 letters)',
    ja: '国コード（英字3文字）',
  },
  strainCountryCodeRecorded: {
    fr: 'Code {code}, déjà attribué à ce pays.',
    en: 'Code {code}, already assigned to this country.',
    ja: 'この国にはコード {code} がすでに割り当てられています。',
  },
  strainCountryCodeTaken: {
    fr: 'Ce code est déjà utilisé dans cette structure pour {name}.',
    en: 'This code is already used in this institution for {name}.',
    ja: 'この機関では、このコードは {name} にすでに使われています。',
  },
  strainCountryLinkCancel: {
    fr: 'Saisir un autre code',
    en: 'Enter another code',
    ja: '別のコードを入力',
  },
  strainCountryLinkOffer: {
    fr: 'Associer ce pays au code {code}',
    en: 'Link this country to code {code}',
    ja: 'この国をコード {code} に関連付ける',
  },
  strainCountryLinked: {
    fr: 'Code {code} de {name}, associé à ce pays à la création de la souche.',
    en: 'Code {code} from {name}, linked to this country when the strain is created.',
    ja: '系統の登録時に、{name}のコード{code}をこの国に関連付けます。',
  },
  strainCountryLocationConflict: {
    fr: 'Ce code est déjà associé à un autre pays. Saisissez un autre code.',
    en: 'This code is already linked to another country. Enter another code.',
    ja: 'このコードは別の国にすでに関連付けられています。別のコードを入力してください。',
  },
  strainCountryNameTaken: {
    fr: 'Le lieu {name} est déjà enregistré dans cette structure avec le code {code}.',
    en: 'The location {name} is already recorded in this institution with code {code}.',
    ja: '採集地 {name} は、この機関にコード {code} で登録済みです。',
  },
  strainCountryRequired: {
    fr: 'Choisissez le pays.',
    en: 'Choose the country.',
    ja: '国を選択してください。',
  },
  strainDonorInstitution: {
    fr: 'Structure donatrice',
    en: 'Donor institution',
    ja: '提供元の機関',
  },
  strainGps: {
    fr: 'Coordonnées GPS (facultatif)',
    en: 'GPS coordinates (optional)',
    ja: 'GPS座標（任意）',
  },
  strainGpsInvalid: {
    fr: 'Saisissez des degrés décimaux, avec au plus six décimales.',
    en: 'Enter decimal degrees with at most six decimals.',
    ja: '度を小数表記で入力してください（小数点以下6桁まで）。',
  },
  strainGpsLatitude: {
    fr: 'Latitude',
    en: 'Latitude',
    ja: '緯度',
  },
  strainGpsLongitude: {
    fr: 'Longitude',
    en: 'Longitude',
    ja: '経度',
  },
  strainGpsOutOfRange: {
    fr: 'La latitude va de -90 à 90 et la longitude de -180 à 180.',
    en: 'Latitude ranges from -90 to 90 and longitude from -180 to 180.',
    ja: '緯度は -90～90、経度は -180～180 の範囲で入力してください。',
  },
  strainGpsPair: {
    fr: 'Indiquez la latitude et la longitude.',
    en: 'Enter both latitude and longitude.',
    ja: '緯度と経度の両方を入力してください。',
  },
  strainName: {
    fr: 'Nom de la souche (facultatif)',
    en: 'Strain name (optional)',
    ja: '系統名（任意）',
  },
  strainOfferBoxMessage: {
    fr: 'La souche {strain} a été créée.',
    en: 'Strain {strain} was created.',
    ja: '{strain}を登録しました。',
  },
  strainOfferBoxTitle: {
    fr: 'Souhaitez-vous créer une boîte ?',
    en: 'Would you like to create a box?',
    ja: '容器を作成しますか？',
  },
  strainProvenanceChoiceRequired: {
    fr: 'Choisissez un lieu existant ou créez-en un.',
    en: 'Choose an existing location or create one.',
    ja: '既存の採集地を選ぶか、新しく登録してください。',
  },
  strainProvenanceCodeTaken: {
    fr: 'Ce code est déjà utilisé. Saisissez un autre code.',
    en: 'This code is already in use. Enter a different code.',
    ja: 'このコードは使用済みです。別のコードを入力してください。',
  },
  strainProvenanceCountryInvalid: {
    fr: 'Choisissez un pays de la liste ou « Pays inconnu ».',
    en: 'Choose a country from the list or “Unknown country”.',
    ja: '一覧から国を選ぶか、「国不明」を選んでください。',
  },
  strainProvenanceCountryUnknown: {
    fr: 'Pays inconnu',
    en: 'Unknown country',
    ja: '国不明',
  },
  strainProvenanceCreate: {
    fr: 'Créer un nouveau lieu',
    en: 'Create a new location',
    ja: '新しい採集地を登録',
  },
  strainProvenanceLabel: {
    fr: 'Nom du lieu de collecte',
    en: 'Collection location name',
    ja: '採集地名',
  },
  strainProvenanceLabelInvalid: {
    fr: 'Vérifiez le nom du lieu ou cochez « Lieu inconnu ».',
    en: 'Check the location name or select “Unknown location”.',
    ja: '採集地名を確認するか、「採集地不明」を選んでください。',
  },
  strainProvenanceLocationUnknown: {
    fr: 'Lieu inconnu',
    en: 'Unknown location',
    ja: '採集地不明',
  },
  strainProvenanceNoMatches: {
    fr: 'Aucun lieu classé ne correspond à ce choix.',
    en: 'No classified locations match this choice.',
    ja: 'この条件に一致する分類済みの採集地はありません。',
  },
  strainProvenanceUnclassified: {
    fr: 'Lieux non classés',
    en: 'Unclassified locations',
    ja: '未分類の採集地',
  },
  strainProvenanceUseCode: {
    fr: 'Utiliser le lieu existant ({code})',
    en: 'Use existing location ({code})',
    ja: '既存の採集地（{code}）を使用',
  },
};
