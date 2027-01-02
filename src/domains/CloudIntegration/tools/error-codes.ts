/**
 * src/domains/CloudIntegration/tools/error-codes.ts
 *
 * Which numbers in the text of an error are codes. A code says what kind of error it is: 401 isn't 503. The others say
 * which document, how many or when, and differ each time. The words around a number tell the two apart, here in English,
 * German and Turkish. These rules are part of `error-fingerprint/v2`, so they don't change (error-fingerprint.ts).
 * docs/adr/0029 says how they were found, and what they leave out.
 */

const { raw } = String;
const any = (...words: readonly string[]) => `(?:${words.join("|")})`;

/** What can stand between a word and its number: `statusCode: 401`, `"code":"401"`, `<code>401`, `error code [258]`. */
const MARKS = raw`[\s"'“”„‘’«»\`\\:=<>(\[{#]{0,6}`;
/** The attributes of an element in XML: `<errorCode xsi:type="xsd:int">401`. */
const ATTRIBUTES = raw`(?: [\w:]+=\\?["'][^"']*["'])+>`;
/** Between a name and its value in JSON, which can be a text in another one: `":"`, `\": \"`. */
const JSON_COLON = raw`\\?" ?: ?\\?`;
const GAP = raw`(?:${MARKS}| (?:[–→-]|-[->]) |${ATTRIBUTES})`;
/** A digit that isn't far away. This and the other limits keep long texts fast. */
const HAS_DIGIT = raw`(?=[\w/.:-]{0,40}\d)`;
/** A code can have letters, too: `08S01`, `M7/021`, `EBMS:0004`, `0x80040e14`. */
const CODE = raw`${HAS_DIGIT}[\w/-]+(?:[.:][\w/-]+)*`;
/** With one of these in front, a word is part of another one, such as `Materialcode`. Turkish has some of them. */
const LETTER = raw`[a-z\d\u00c0-\u024f]`;

/** status code, errorCode, Fehlercode; not: default code, secret code */
const KIND_OF_CODE = any(
  "status|err(?:or)?|resp(?:onse)?|(?<!sec)ret(?:urn)?|reply|exit|reason|result|(?<!de)fault|failure|completion",
  "message|msg|sql|sub",
  "fehler|antwort|r(?:ü|ue)ckgabe",
);
/** hata kodu, 17 hata koduyla; not: ücret kodu */
const KIND_OF_KODU = any(
  "hata|durum|stat[üu]s?|d[öo]n[üu][şs]|yan[ıi]t|cevap|sonu[çc]|neden|sebep",
  raw`(?<!${LETTER})re[dt]`,
);
/** error 1205, ERR-1205, Fehler 1205, Hata 1205 */
const ERROR = ["err(?:or)?", "fehler", "hata(?:s[ıi])?"];
/** With one of these in front it is a count: Total failed: 417, Anzahl Fehler: 417, Items per call: 417 */
const NO_TOTAL = "(?<!(?:total|anzahl|gesamt|toplam|per|pro) )";
/** status 51 */
const STATUS = any("status|durumu?|stat[üu](?:s[üu])?");
/** Between such a word and its number: returned 503, returned: '503', answered (503) */
const TO = raw`[\s:('"\[-]{1,4}`;
/** Response: 1163 */
const ANSWER = any("answer(?:ed)?|respon(?:se|ded|ds)|antwort(?:ete)?|yan[ıi]t[ıi]?|ceva(?:p|b[ıi])");
/** Logon failed: 401, Anmeldung fehlgeschlagen: 401 */
const FAILED = any(
  "failed|unsuccessful|rejected|refused|denied|aborted",
  "fehlgeschlagen|abgelehnt|verweigert|abgebrochen",
  "ba[şs]ar[ıi]s[ıi]z(?: oldu)?|reddedildi",
);
/** failed with 503, exits with code 1; not: an order with 417 */
const ENDED_WITH = any(
  raw`(?:error|exception|fault|response|fail(?:s|ure|ing)?|(?:exit|end)(?:s|ed|ing)?|quits?|terminat(?:e[sd]?|ing)) with`,
  raw`(?:died|crashed|finished|completed|stopped|closed|returned|responded|answered|replied|came back|${FAILED}) with`,
  raw`(?:fehler|antwort(?:ete?)?|abbruch|endete?|exit|${FAILED}) mit`,
);
/** What is counted: 450 rows, 1500 ms */
const THINGS = [
  "records|rows|items|lines|entries|documents|orders|messages|files",
  "zeilen|(?:daten)?s(?:ä|ae)tzen?|positionen|belege|nachrichten|dateien",
];
/** Fetching orders failed: 401, Access denied (403); not: Failed: 450, Orders rejected: 450 */
const HAS_FAILED = raw`(?<=${LETTER} )${NO_TOTAL}(?<!${any(...THINGS, "kay[ıi]tlar")} (?=rejected|abgelehnt|reddedildi))${FAILED}`;
/** returned 503, error occurred: 503; not: expected: 1000; received: 417 */
const RETURNED = any(
  raw`returned|returns|got|(?<!; )received|occurr?ed|aufgetreten|olu[şs]tu|${HAS_FAILED}`,
  raw`lieferte?|meldete?|gab|kam|${ENDED_WITH}`,
);
/** Could not fetch token: 401 */
const CALLED = ["request", "call", "token", "service", "server", "backend", "api", "mail", "smtp", "ftp", "meldung"];
/** Servis 503 döndü */
const WAS_THE_ANSWER = any("hatas[ıi]|yan[ıi]t[ıi]|cevab[ıi]|d[öo]nd[üu]|verdi|al(?:d[ıi]|[ıi]nd[ıi])");
/** 503 ile yanıt verdi */
const ENDED_WITH_IT = any("red|ba[şs]ar[ıi]s|sonu[çc]|d[öo]n|yan[ıi]t|cevap");
/** rejected: AC04, as banks give their reasons */
const REASON = any("reason|rejected|rejection|rjct|cd|grund|neden[ıi]?|sebe[bp]i?");

/** All that stands behind a number that counts. */
const COUNTED = any(
  ...THINGS,
  "errors|warnings|attempts|times|pieces|days|hours|minutes|seconds|bytes|ms",
  "warnungen|st(?:ü|ue)ck|stunden|minuten|sekunden",
  "sat[ıi]r|kay[ıi]t|adet|belge|dosya|mesaj|dakika|saniye",
);
/** The name of a count: Records ok, Warnungen; not: Orders: 4711 */
const COUNT = any(
  raw`${any(...THINGS)} \S+`,
  "warn(?:ings?|ungen)|total|sent|ok|processed|skipped|gesamt|gesendet|verarbeitet|uyar[ıi]|toplam|ba[şs]ar[ıi]l[ıi]",
);
/** Another count comes next: Records failed: 417, Records ok: 12 */
const IN_A_LIST = raw` ?[\n,;|] ?${COUNT} ?[:=] ?(?:\d{5}|\d[\d.]* ?(?:$|[\n,;|]))`;
/** With these a sentence goes on behind a code: returned 503 for order 4711. Any other word could be what it counts. */
const GOES_ON = [
  "for|from|when|while|after|before|during|because|due|since|until|instead|as|on|at|in|by|to|with|without|and|or|but|again",
  "the|caused|null|(?:message|reason|body|details)(?= ?[:=])",
  raw`und|oder|aber|an|auf|bei|beim|für|nach|weil|wegen|vo[nm](?! \d)|ab|zur(?:ü|ue)ck`,
  "beendet|abgebrochen|fehlgeschlagen|abgelehnt|(?:be|ge)?antwortet|geliefert|gemeldet|zur(?:ü|ue)ckgegeben",
  "ve|veya|ile|için",
];
/** With these it also goes on behind a document: Order with 417 is blocked. So they only count behind an answer. */
const OF_ANY_NUMBER = [
  "is|was|has|had|does|did|can|cannot|could|will|would|must|should|not|only|once|twice|rather|then",
  "if|so|though|although|which|that|under|via|within",
  "ist|war|wird|wurde|hat|hatte|kann|konnte|darf|muss|soll|nicht|nur|da|obwohl|wenn",
  "ama|çünkü",
];
/** Behind a number that counts nothing and is no part of a longer one. */
const ALONE = raw`(?!\w|[.,:/-]\d| ?(?:%|${COUNTED}\b))`;
/** Behind a code: the end of the text or of a line, a mark, or one of these words. */
const before = (...words: readonly string[]) =>
  raw`(?=$|\n|[^\w\s.,:%/]|[.,:](?!\d)| (?:[(\[{<>="'|:;,.!…–—-]|${any(...words)}(?!\w)))`;
const NO_NOUN = before(...GOES_ON);
/** returned code 503, failed with code 12, mit Code 8 beendet; not: company code 1000, a product with code 12 */
const WITH_CODE = any(
  raw`(?<!${LETTER}[ _-]?)`,
  raw`(?<=(?:returned|returns|returning|responded|answered|got|received|unexpected|${ENDED_WITH})(?: the| an?| dem| einem)? )`,
  raw`(?<=mit (?:dem )?)(?=code \S+ (?:beendet|abgebrochen|fehlgeschlagen|abgelehnt|geantwortet))`,
  // With these only a short number: sent code 503, lieferte den Code 503
  raw`(?<=(?<!${LETTER})(?:sent|sends|gave|gives|reporte?[ds]|sendete?|lieferte?|meldete?)(?: the| an?| den| einen)? )(?=code${MARKS}-?\d{1,3}(?!\d))`,
  // And with these only a status: the response had code 503; not: the code 417 is unknown
  raw`(?<=(?<!${LETTER})(?:with|the|an?|ha[ds]|mit|de[mn]|einen|hat) )(?=code${MARKS}[45]\d\d${NO_NOUN})`,
  // Of a database. In SAP a vendor is a supplier, and its number is longer.
  raw`(?<=vendor[ _-]?)`,
);
/** Mail: 550 5.7.1; not: 450 4.123.456,00 EUR */
const OF_MAIL = raw`[45]\d\d[ -][45]\.\d+\.\d+(?![.,]*\d)`;
/** The status of an answer, where the words in front of it could also announce a count. */
const ANSWERED = any(OF_MAIL, raw`[45]\d\d${before(...GOES_ON, ...OF_ANY_NUMBER)}`);
/** The same, where they could also announce a document. */
const STATUS_OR_DOCUMENT = any(OF_MAIL, raw`[45]\d\d(?!${IN_A_LIST})${NO_NOUN}`);

/** Two digits of an IDoc stay in front of any word, those of another status only if it isn't what they count. */
const SHORT_STATUS = any(
  raw`(?<=idoc\W{0,3}${STATUS}\W{1,6})\d\d${ALONE}`,
  raw`\d\d?(?!-\d)${before(...GOES_ON, ...OF_ANY_NUMBER, "of")}`,
);

/** What says behind a number that it is a code. */
const NUMBER_FIRST = any(
  // a 503 error, 401 hatası, Servis 503 döndü, ein 503-Fehler; not: 450 error messages, 450 hata
  raw`[45]\d\d(?: (?:(?:error|response|status)\b(?! (?:message|record|entr|item|line|row|document))|${WAS_THE_ANSWER}|ile ${ENDED_WITH_IT})|-fehler)`,
  // 17 hata koduyla, 1205 numaralı hata, 503 kodu döndü
  raw`\d{1,5} (?:${KIND_OF_KODU} kodu(?! bulundu)|(?:kodlu|numaral[ıi]|no['’]?lu) hata)`,
  raw`[45]\d\d kodu(?:nu)? (?:d[öo]nd|verdi|ald[ıi]|al[ıi]nd)`,
  // 127 koduyla sonlandı, 503 kodu ile yanıt verdi; not: 4711 koduyla
  raw`\d{1,3} kodu(?:yla| ile)(?!\w)`,
  OF_MAIL,
);

/** The class of a message in ABAP: M7, 00, ZSD_ORDER, /ACME/SD; not: 4711 */
const CLASS = raw`(?:00|(?=[\d/]*[a-z])[\w/]{2,20})`;

const RULES: readonly string[] = [
  // HTTP response '503: …', HTTP/1.1 401, HTTP Status-Code=401, HTTP_STATUS_401; not: httpPort 443
  raw`https?(?:\/#)?(?:[ _-]?(?:status|response|error|return|result|code)){0,4}[_-]?${GAP}[1-9]\d\d(?:\.\d\d?)?(?![.,]*\d)`,
  // statusCode: 401, ERRORCODE=-4499, Fehlercode 1205, hata kodu: 1205, SQL state [HY000], error number 1205, and with
  // the class of a message in ABAP: error code M7 021; not: /errorCode/4711 in an address
  raw`(?:${KIND_OF_CODE}[ _-]?[ck]ode(?:s|value)?|r(?:ü|ue)ckgabewert|${KIND_OF_KODU}[ _-]?kodu?(?:nuz)?|sql[ _-]?(?:state|error)|${any(...ERROR)}[ _-]?(?:number|nummer|numaras[ıi]|n[or]\b\.?)|hresult|subrc)(?: (?:is|was|of|ist|war|lautet))?(?!\/)${GAP}(?:[a-z][a-z\d] \d{3}${ALONE}|${CODE})`,
  // Code: 550, "code":"M7/021"; not: Code 10012345
  raw`${WITH_CODE}(?:code|kodu?)(?!\/)${GAP}${HAS_DIGIT}(?![a-z/_-]*\d{6})${CODE}`,
  // status 401, IDoc status 51, a status of 503, Belge durumu 1195; not: status 3 of 12, status 91%, status: 3 failed
  raw`${STATUS}(?: (?:is|was|ist|war|lautet)|(?<=\ba status) of)?${GAP}(?:\d{3,4}${ALONE}|${SHORT_STATUS})(?! (?:of|von) \d{1,5}(?!\d))`,
  // Error 1205, ERROR [500], Fehler 1205, Hata 1205; not: Error: 4711 doesn't exist
  raw`${NO_TOTAL}${any(...ERROR)}[ _-]?(?:[(\['=]|# ?)?\d{3,5}${ALONE}`,
  // RC=8, RC -10, "rc":"8"
  raw`\brc[\s"'\\:=>(]+-?\d{1,4}${ALONE}`,
  // Response: 1163 - …; not: response 450 ms
  raw`\b${ANSWER}(?: (?:was|is|war|ist|with|mit))?${TO}\d{3,4}${NO_NOUN}`,
  // Of a mail server, without the second code: SMTPSendFailedException: 554 Transaction failed
  raw`smtp\w{0,20}exception: (?:${OF_MAIL}|\d{3}(?!\d))`,
  // returned 503, failed with 401, Exception: 500; not: returned 450 rows, IndexOutOfBoundsException: 450
  raw`(?:\b${RETURNED}(?!: ?\d+${IN_A_LIST})|(?<!index\w{0,30})exception)(?: an?)?${TO}${ANSWERED}`,
  // down with a 503, mit 503 beendet; not: Order with 417 is blocked
  raw`\b(?:with|mit)(?: a)?${TO}${STATUS_OR_DOCUMENT}`,
  // Could not fetch token: 401, error: (403), "error":503, Lesefehler: 503, Servis hatası: 503; not: Failed: 450
  raw`${NO_TOTAL}${any(...ERROR, ...CALLED)}\\?"?(?: ?[:(\[=] ?\\?["(]?| - )${STATUS_OR_DOCUMENT}`,
  // 503 error, 17 hata koduyla
  raw`\b${NUMBER_FIRST}`,
  // exited with 127, Exit value: 1; not: exited with 12 warnings
  raw`exit(?:ed|s)? (?:with|value)[ :(]+\d{1,3}${NO_NOUN}`,
  // Banks: reason C04, rejected: AC04, rejected with AC04, RJCT/AC01, <Rsn><Cd>AC01; not: reason A4711
  raw`${REASON}(?: with)?[\s"'\\:=>(\[/]{1,6}[a-z]{1,2}\d\d(?!\w)`,
  // IBM MQ: Reason '2035'; not: Reason: 450 rows are missing
  raw`reason[\s"'\\:=>(\[]{1,6}\d{1,4}${NO_NOUN}`,
  // Oracle, Microsoft Entra ID, SuccessFactors, AS4, HANA
  raw`\b(?:ora-|pls-|tns-|aadsts|coe|lgn|ebms:)\d+|jdbc: \[\d+\]`,
  // ABAP: Message 016 of class SDEST, Message no. M7021, Meldungsnr. M7021; not: Message no. 4711 or PO4500012345
  raw`message (?:number )?\d{3} of class [\w/]+`,
  raw`(?:message no|meldungsnr|mesaj no)\.?:? (?![\w/]*\d{6})${CLASS}\d{3}(?!\w)`,
  // and with the names of its fields: <TypeID>021(M7)</TypeID>, <ID>M7</ID><NUMBER>021</NUMBER>,
  // "MSGID":"M7","MSGNO":"021"
  raw`\btypeid(?:>|${JSON_COLON}")\d{3}\(${CLASS}\)`,
  raw`\b(?:msg)?id(?:>|${JSON_COLON}")${CLASS}(?:<\/(?:msg)?id> ?<|\\?" ?, ?\\?")(?:number|msgn[or])(?:>|${JSON_COLON}"?)\d{3}(?!\d)`,
  // Active Directory, through LDAP: AcceptSecurityContext error, data 52e
  raw`acceptsecuritycontext error, data \w+`,
  // SAP's OData adapter: `Unauthorized : 401 : HTTP/1.1`
  raw`: \d{3} : http\/`,
  // SFTP: `cause: 4: /out`, `SftpException: 4: /out`
  raw`(?:caused?(?: by)?|(?<!index\w{0,30})exception): \d{1,3}:(?!\d)`,
];

/** Any of the codes with the words that make it one, for an expression that doesn't tell capitals from small letters. */
export const ERROR_CODE = RULES.join("|");
