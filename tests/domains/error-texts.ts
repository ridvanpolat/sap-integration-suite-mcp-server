/**
 * tests/domains/error-texts.ts
 *
 * Error texts in groups, by which the rules of `error-fingerprint/v2` are checked (docs/adr/0029). The forms are those of
 * SAP's adapters, Camel, CXF, Java, databases, mail servers, banks and scripts. Hosts, names and numbers are made up.
 */

export type Group = readonly [what: string, texts: readonly string[]];

/** One group for each word. */
const each = (words: readonly string[], texts: (word: string) => readonly string[]): Group[] =>
  words.map((word) => [word, texts(word)]);
/** One text for each status of an answer. */
const statuses = (text: (status: string) => string) => ["401", "404", "500", "503"].map(text);
/** One text for each of two codes. Small ones show that the rule goes by the words, and not by the length. */
const small = (text: (code: string) => string) => ["12", "17"].map(text);
const large = (text: (code: string) => string) => ["1205", "2627"].map(text);
const x = (length: number) => "x".repeat(length);

const TURKISH_DAYS = [
  ...["Pazartesi", "Salı", "Çarşamba", "Perşembe", "Cuma", "Cumartesi", "Pazar"],
  ...["Pzt", "Sal", "Çar", "Per", "Cum", "Cmt", "Paz"],
];

/** As many errors as texts: a code differs, or a name. */
export const DIFFERENT: readonly Group[] = [
  // HTTP
  ...each(
    [
      ...["HTTP", "HTTPS", "HTTP/1.1", "HTTP/2", "HTTP status", "HTTP response", "HTTP error", "HTTP return code"],
      ...["HTTP Status-Code=", "HTTP_STATUS_", "httpStatus:", "httpCode:", "HTTP response code:", "HTTP durum kodu"],
      ...["HTTP result", "HTTP-"],
    ],
    (name) => statuses((status) => `Receiver failed (${name} ${status})`.replace(/(?<=[=_-]) /, "")),
  ),
  ["a status without a reason", statuses((status) => `HTTP response '${status}: ' from https://erp.acme.example/ws`)],
  ["a status and its second part", ["HTTP Error 401.1", "HTTP Error 401.2"]],
  ["an error of a Windows client", ["HTTP error 12029", "HTTP error 12002"]],
  ["SAP's OData adapter", statuses((status) => `OsciException: : ${status} : HTTP/1.1`)],
  ["Camel", statuses((s) => `HTTP operation failed invoking https://erp.acme.example/orders with statusCode: ${s}`)],
  ["Java", statuses((s) => `Server returned HTTP response code: ${s} for URL: https://erp.acme.example/orders`)],

  // The end of a line: what comes next isn't what the number counts
  [
    "a status, and what SAP writes below it",
    statuses(
      (s) =>
        `com.sap.it.rt.adapter.http.api.exception.HttpResponseException: ${s}\nThe MPL ID for the failed message is : AGc1wXyZ_0123456789abcdefghi`,
    ),
  ],
  ...each(["\n", "\r\n", "\r", " \n\n ", "\n\t"], (end) =>
    statuses((s) => `Server returned ${s}${end}Order in the answer: 4711`),
  ),
  ...each(["Server response:", "Error", "Status"], (word) =>
    large((code) => `${word} ${code}\nOrder in the answer: 4711`),
  ),
  ...each(["Exit value:", "Status:", "Reason:"], (word) => small((code) => `${word} ${code}\nOrders: 4711`)),
  ...each(["Attempts: 3", "Order: 4711", "Messages: none", "Errors : none", "Mesaj = yok"], (line) =>
    statuses((s) => `Error: ${s}\n${line}`),
  ),
  ...each(
    [
      ...["attempts: 3", "order: 4711", "errors: 3", "total time: 1200 ms", "files: none, order: 4711"],
      ...["files sent in all: 12", "ok"],
    ],
    (words) => statuses((s) => `Call failed: ${s}, ${words}`),
  ),
  ...each(["with ", "with a ", "with: '"], (words) => statuses((s) => `The receiver is down ${words}${s}`)),
  ["several orders that failed", statuses((s) => `Sending orders failed: ${s}`)],
  ["several orders in an address", statuses((s) => `GET /orders returned ${s}`)],
  ["an answer that is wrong", statuses((s) => `The call failed with ${s} which is wrong`)],
  ...each(
    [
      ...["Messages stay in the queue", "Documents were not posted", "Kayıt bulunamadı", "Total time: 1200 ms"],
      ...["Messages in queue: 12", "Orders: 4711", "Warning: 199 nothing", "Ordersystem: 12"],
    ],
    (line) => statuses((s) => `Call failed: ${s}\n${line}`),
  ),
  ...each(["Order: 450", "Quantity: 503", "Records read: 450"], (line) => statuses((s) => `${line}\nStatus: ${s}`)),
  ...each(["Warnings: ...", "Total: 1200 ms", "Total time: 12345 ms"], (line) =>
    statuses((s) => `Error: ${s}\n${line}`),
  ),
  ...each(["exception: @", "call failed with @"], (words) =>
    statuses((s) => `The ${words.replace("@", String(s))}, sent: 12`),
  ),

  // How a failure is put, in three languages
  ...each(
    [
      ...[
        "Logon failed: @",
        "Logon unsuccessful: @",
        "Request rejected: @",
        "Request refused (@)",
        "Access denied - @",
      ],
      ...["Upload aborted: @", "Anmeldung fehlgeschlagen: @", "Anfrage abgelehnt (@)", "Zugriff verweigert - @"],
      ...["Verbindung abgebrochen: @", "Ein Fehler ist aufgetreten: @", "Giriş başarısız: @", "Giris basarisiz (@)"],
      ...["İstek başarısız oldu: @", "İstek reddedildi: @", "Hata oluştu: @", "Hata olustu: @"],
      ...["Fetching orders failed: @", "Transfer of files aborted: @", "Abruf der Belege fehlgeschlagen: @"],
      ...["Request refused with @ which is new", "Anfrage abgelehnt mit @ nur heute", "Exit mit @ nur heute"],
      ...[
        "It came back with @ which is new",
        "Anfrage mit @ vom Server beantwortet",
        "Anfrage mit @ von dort beantwortet",
      ],
    ],
    (text) => statuses((s) => text.replace("@", String(s))),
  ),
  ...each(["Message: none", "reason=none", "Body : none", "details: none"], (words) =>
    statuses((s) => `Error: ${s} ${words}`),
  ),

  // The kind of a code, in two or three languages
  ...each(
    [
      ...["status", "err", "error", "resp", "response", "ret", "return", "reply", "exit", "reason", "result", "fault"],
      ...["failure", "completion", "message", "msg", "vendor", "sql", "sub"],
    ],
    (kind) => [...small((code) => `Call refused, ${kind} code ${code}`), ...small((code) => `{${kind}Code=${code}}`)],
  ),
  ...each(
    [
      ...["Fehlercode", "Antwortcode", "Rückgabecode", "Rueckgabecode", "Rückgabewert", "Rueckgabewert", "Fehlerkode"],
      ...["Hata kodunuz:", "Error codes:", "statusCodeValue:"],
    ],
    (kind) => small((code) => `${kind} ${code}`),
  ),
  ...each(
    [
      ...["hata", "durum", "dönüş", "donus", "yanıt", "yanit", "cevap", "sonuç", "sonuc", "neden", "sebep", "ret"],
      ...["red", "statü", "statu", "status", "HATA", "DURUM", "DÖNÜŞ", "YANIT", "SONUÇ"],
    ],
    (kind) => [...small((code) => `${kind} kodu: ${code}`), ...small((code) => `İstek ${code} ${kind} koduyla bitti`)],
  ),
  ["SQLCODE", ["SQLCODE=-803", "SQLCODE=-911"]],
  ["SQLSTATE", ["SQLSTATE=23505", "SQLSTATE=40001", "SQL state [HY000]", "SQL state [08S01]"]],
  ["Hibernate", ["SQL Error: 62", "SQL Error: 65"]],
  ...each(
    ["error number", "Fehlernummer", "error no.", "Fehler-Nr.", "hata numarası", "hata numarasi", "hata no:"],
    (name) => small((code) => `Backend: ${name} ${code}`),
  ),
  ["errno", ["connect failed [Errno 111]", "connect failed [Errno 110]"]],
  ["HRESULT", ["Failed, HRESULT: 0x80070005", "Failed, HRESULT: 0x80131904"]],
  ["sy-subrc", ["Function failed, sy-subrc = 4", "Function failed, sy-subrc = 8"]],
  ...each(["is", "was", "of"], (verb) => small((code) => `An error code ${verb} ${code}`)),
  ...each(["ist", "war", "lautet"], (verb) => small((code) => `Der Fehlercode ${verb} ${code}`)),
  ...each(
    [
      ...[": 12", " = 12", "=>12", " (12)", " [12]", " #12", " '12'", ' "12"', ">12</code>", String.raw`\":\"12\"`],
      ...[" - 12", " – 12", " -- 12", " -> 12", " → 12", " “12”", " „12“", " ‘12’", " «12»", " `12`", "{12}", "=<12>"],
      ...["”: 12", "’: 12", "»: 12"],
      ...[' xsi:type="xsd:int">12<', " a='1' b='2'>12<", String.raw` xsi:type=\"xsd:int\">12<`],
    ],
    (rest) => small((code) => `Backend: error code${rest.replace("12", code)}`),
  ),
  ["a code in hexadecimal digits", ["Error code 0x80040e14", "Error code 0x80070005", "Error code 80040e14"]],
  ["a code with a colon", ['<eb:Error errorCode="EBMS:0004"/>', '<eb:Error errorCode="EBMS:0301"/>']],
  ["a code with a slash", ['{"code":"M7/021"}', '{"code":"M7/022"}', '{"code":"F5/021"}']],
  ["a code with letters, then a document", ["Error code E4711 in document 12", "Error code E4712 in document 12"]],
  ["a class and a number", ["M7 021", "M7 022", "F5 021", "VL 021"].map((code) => `Error code ${code}: refused`)],
  ...each(
    [
      ...[
        "&lt;code&gt;12&lt;/code&gt;",
        "{&quot;code&quot;:12}",
        "{&amp;quot;code&amp;quot;:12}",
        "&apos;code&apos;:12",
      ],
      ...["{&#34;code&#34;:12}", "{&#x22;code&#x22;:12}"],
    ],
    (text) => small((code) => `The answer was ${text.replace("12", code)}`),
  ),
  ["a code that names HTTP", statuses((status) => `Error code: HTTP ${status}`)],
  ["a code alone", ["File operation failed: . Code: 550", "File operation failed: . Code: 421"]],
  ["a code alone, in Turkish", ['{"kod":"12","mesaj":""}', '{"kod":"17","mesaj":""}']],
  ["a code of SOAP", ["<faultcode>env:100</faultcode>", "<faultcode>env:200</faultcode>"]],
  ...each(
    [
      ...["error", "exception", "failed", "failure", "fault", "exited", "ended", "terminated", "finished", "completed"],
      ...["stopped", "aborted", "rejected", "closed", "response", "returned", "responded", "answered", "replied"],
    ],
    (word) => large((code) => `Upload ${word} with code ${code}`),
  ),
  ...each(["returned", "returns", "got", "received", "unexpected"], (word) =>
    small((code) => `Price service: ${word} code ${code}`),
  ),
  ...each(["beendet", "abgebrochen", "fehlgeschlagen", "abgelehnt", "geantwortet"], (end) => [
    ...large((code) => `Programm mit Code ${code} ${end}`),
    ...large((code) => `Programm X mit dem Code ${code} ${end}`),
  ]),
  ...each(
    ["Fehler", "Antwort", "antwortet", "antwortete", "Abbruch", "endete", "beendet", "abgebrochen", "fehlgeschlagen"],
    (word) => large((code) => `Programm X: ${word} mit Code ${code}`),
  ),
  ...each(
    [
      ...["quit with", "quits with the", "ended with an", "ends with a", "exits with", "fails with", "died with"],
      ...["crashed with", "terminate with", "terminates with", "terminated with the", "terminating with"],
      ...["fail with", "failing with", "exit with", "exiting with", "end with", "ending with", "came back with"],
      ...["Exit mit", "returned a", "returns the", "returning"],
      ...["responded", "answered", "sent", "sends the", "gave", "gives a", "reported", "reports an", "endet mit"],
      ...["endete mit dem", "antwortet mit einem", "sendet den", "sendete", "liefert", "lieferte den", "meldet"],
      ...["meldete einen"],
    ],
    (words) => ["8", "127"].map((code) => `The program ${words} code ${code}`),
  ),
  ...each(
    [
      ...["It is down with", "It is down with the", "The response had", "The response has", "Der Server hat"],
      ...["Ende mit"],
      ...["Er hat einen", "Ende mit dem", "Er hat den", "This is a", "This is an"],
    ],
    (words) => statuses((status) => `${words} code ${status}`),
  ),
  ["a negative code", ["-1", "-2"].map((code) => `The program sent code ${code}`)],
  ...each(["Yanıt", "Yanit", "Cevap"], (word) => large((code) => `${word}: ${code}`)),
  ["a code with marks behind a verb", ["8", "127", "-1"].map((code) => `The program died with code: '${code}'`)],
  ["several codes", ["errCode=12, retCode=3", "errCode=12, retCode=4", "errCode=17, retCode=3"]],

  // A status, and the number of an error
  ...each(["status", "durum", "durumu", "statü", "statüsü", "statu", "statusu"], (word) => [
    ...["51", "56", "1195", "1210"].map((status) => `IDoc ${word} ${status}`),
  ]),
  ...each(["is", "was", "ist", "war", "lautet"], (verb) =>
    ["51", "56"].map((status) => `IDoc 4711: status ${verb} ${status}`),
  ),
  ...each(["IDoc status 51", "IDoc-Status: 51", "IDoc (status 51)", "IDoc statüsü: 51"], (text) =>
    ["51", "53"].map((status) => `${text.replace("51", status)} Document 4711`),
  ),
  ["a status of", ["51", "56"].map((status) => `The IDoc has a status of ${status}`)],
  ["a status in JSON", statuses((status) => `Call failed: {"status":${status},"path":"/orders"}`)],
  ["a status and a document", ["30", "90"].map((status) => `Delivery status ${status} of 8000001234 is final`)],
  ...each(["error", "err", "Fehler", "Hata", "hatası", "hatasi"], (word) =>
    large((code) => `Backend: ${word} ${code}`),
  ),
  ...each(
    [
      ...["error-1205", "error_1205", "error (1205)", "error [1205]", "error '1205'", "error=1205", "error #1205"],
      ...["error # 1205", "ERR-1205", "ERR_1205"],
    ],
    (text) => large((code) => `Backend ${text.replace("1205", code)}`),
  ),
  ...each(["RC=8", "RC(8)", "RC: 8", "RC 8", "RC -8", '"rc":"8"', "'rc':'8'", String.raw`\"rc\":8`, "<rc>8<"], (text) =>
    ["8", "12"].map((code) => `Program ended, ${text.replace("8", code)}`),
  ),

  // The status of an answer, without the word
  ...each(
    [
      ...["Answer:", "The service answered", "Response:", "The response is", "The response was", "It responded with"],
      ...["It responds with", "Antwort:", "Die Antwort ist", "Die Antwort war", "Der Dienst antwortete mit"],
      ...["Servis yanıtı:", "Servis yaniti:"],
      ...["Servis cevabı:", "Servis cevabi:"],
    ],
    (start) => ["1163", "1164"].map((code) => `${start} ${code}`),
  ),
  ...each(
    [
      ...["returned", "returns", "failed:", "ended with", "got", "received", "ended mit", "liefert", "lieferte"],
      ...[
        "meldet",
        "meldete",
        "gab",
        "returned a",
        "returned an",
        ": es kam",
        ": an error occurred:",
        ": an error occured:",
      ],
    ],
    (word) => statuses((status) => `Price service ${word} ${status}`),
  ),
  ["an exception", statuses((status) => `com.acme.ApiException: ${status}`)],
  ["an exception of a script", statuses((status) => `javax.script.ScriptException: java.lang.Exception: ${status}`)],
  ...each(
    [
      ...["for order 4711", "from the server", "when calling it", "while posting", "after the last attempt"],
      ...["before the upload", "during the upload", "because of a lock", "due to a lock", "since midnight"],
      ...["until noon", "instead of 200", "as its answer", "on the first call", "at the last step", "in step Send"],
      ...["by mistake", "to the caller", "with a text", "without a text", "and a text", "or nothing", "but no text"],
      ...["again", "null", "und einen Text", "oder nichts", "aber keinen Text", "an den Aufrufer", "auf die Anfrage"],
      ...["bei der Anfrage", "beim Aufruf", "für den Auftrag", "nach dem Aufruf", "weil er steht", "wegen Wartung"],
      ...["ab", "zurück", "zurueck", "beendet", "abgebrochen", "fehlgeschlagen", "abgelehnt", "antwortet"],
      ...["beantwortet", "geantwortet", "ve metin yok", "veya metin yok", "ile ilgili", "için metin yok"],
      ...["is wrong", "was wrong", "has no text", "had no text", "does no harm", "did no harm", "can be wrong"],
      ...["cannot be right", "could be wrong", "will stay", "would be wrong", "must be wrong", "should be 200"],
      ...["not 200", "only", "once", "twice", "rather than 200", "then a text", "if called", "so it ended"],
      ...["though it is up", "although it is up", "which is wrong", "that is wrong", "under load", "via the proxy"],
      ...["within an hour", "ist falsch", "war falsch", "wird falsch", "wurde gesendet", "hat Folgen", "hatte Folgen"],
      ...[
        "kann falsch sein",
        "konnte falsch sein",
        "darf nicht sein",
        "muss falsch sein",
        "soll 200 sein",
        "nicht 200",
      ],
      ...["nur heute", "da er steht", "obwohl er geht", "wenn er steht", "von dort", "vom Dienst", "geliefert"],
      ...["gemeldet", "zurückgegeben", "zurueckgegeben", "ama metin yok", "çünkü metin yok"],
      ...["The ID is missing", "Caused by: a limit", "Message: none", "Reason: none", "Body: none", "Details: none"],
      ...["(no text)", "[no text]", "{}", "<no text>", "> no text", "= no answer", '""', "''", "| no answer"],
      ...[": no answer", "; no answer", ", no answer", ". No answer", "! No answer", "… no answer", "- no answer"],
      ...["– no answer", "— no answer"],
    ],
    (rest) => statuses((status) => `Price service returned ${status} ${rest}`),
  ),
  ...each(
    [
      ...["request", "call", "token", "service", "server", "backend", "API", "mail", "SMTP", "FTP", "Meldung"],
      ...["error", "err", "Fehler", "Lesefehler", "Hata", "servis hatası"],
    ],
    (word) => statuses((status) => `Problem, ${word}: ${status}`),
  ),
  ...each(
    [
      ...["error: (401)", '{"error":401}', '{"error": "401"}', String.raw`{\"error\":401}`],
      ...[String.raw`{\"error\":\"401\"}`],
    ],
    (text) => statuses((status) => `The answer was ${text.replace("401", status)}`),
  ),
  ...each(["(401)", "[401]", "= 401", "- 401"], (text) =>
    statuses((status) => `No answer from the backend ${text.replace("401", status)}`),
  ),
  ...each(["error", "response", "status"], (word) => statuses((status) => `The backend sent a ${status} ${word}.`)),
  ["a 503 error, in German", statuses((status) => `Im Dienst trat ein ${status}-Fehler auf`)],
  ...each(
    [
      ...["hatası var", "hatasi var", "yanıtı geldi", "yaniti geldi", "cevabı geldi", "cevabi geldi", "döndü", "dondu"],
      ...["verdi", "aldı", "aldi", "alındı", "alindi"],
    ],
    (rest) => statuses((status) => `Fiyat servisi ${status} ${rest}`),
  ),
  ...each(
    [
      ...["reddedildi", "başarısız oldu", "basarisiz oldu", "sonuçlandı", "sonuclandi", "döndü", "dondu"],
      ...["yanıt verdi", "yanit verdi", "cevap verdi"],
    ],
    (end) => statuses((status) => `İstek ${status} ile ${end}`),
  ),
  ...each(
    [
      ...["koduyla yanıt verdi", "koduyla yanit verdi", "kodu ile yanıt verdi", "kodunu verdi", "kodu döndürdü"],
      ...["kodu dondurdu", "kodu aldı", "kodu aldi", "kodu alındı", "kodu alindi"],
    ],
    (rest) => statuses((status) => `Fiyat servisi ${status} ${rest}`),
  ),
  ...each(["koduyla", "kodu ile"], (words) => ["8", "127"].map((code) => `Program ${code} ${words} sonlandı`)),
  ...each(["kodlu", "numaralı", "numarali", "no'lu", "no’lu", "nolu"], (word) =>
    small((code) => `${code} ${word} hata oluştu`),
  ),

  // Programs, mail, banks and products
  ["mail", ["Refused: 550 5.1.1", "Refused: 550 5.7.1", "Refused: 550-5.2.1", "Refused: 550-5.2.2"]],
  ...each(["SMTPSendFailedException", "SMTP"], (name) =>
    ["550 5.7.1", "550-5.7.1", "550-5.7.26"].map((code) => `${name}: ${code} refused`),
  ),
  ...each(["SMTPException", "SMTPSendFailedException"], (name) =>
    ["550", "554", "535"].map((code) => `${name}: ${code} Refused`),
  ),
  ...each(["exited with", "exits with", "exit with", "exit value"], (word) =>
    ["1", "127"].map((code) => `The script ${word} ${code}`),
  ),
  ...each(
    [
      ...["reason", "rejected", "rejection", "RJCT", "Ablehnungsgrund", "ret neden", "ret nedeni", "ret nedenı"],
      ...["ret sebep", "ret sebebi", "rejected with"],
    ],
    (word) => ["AM04", "AM05"].map((code) => `Transfer: ${word} ${code}`),
  ),
  ["a reason with one letter", ["Transfer refused, reason: C04", "Transfer refused, reason: C11"]],
  ["a reason behind a slash", ["Transfer RJCT/AM04", "Transfer RJCT/AM05"]],
  ["a reason in XML", ["<Rsn><Cd>AM04</Cd></Rsn>", "<Rsn><Cd>AM05</Cd></Rsn>"]],
  ["IBM MQ", ["Completion Code '2', Reason '2035'.", "Completion Code '2', Reason '2059'."]],
  ...each(["ORA", "PLS", "TNS"], (name) => [`Insert failed: ${name}-00201`, `Insert failed: ${name}-12541`]),
  ["Microsoft Entra ID", ["Sign-in failed with AADSTS700016.", "Sign-in failed with AADSTS7000222."]],
  ...each(["COE", "LGN"], (name) => [`[${name}0031]Refused`, `[${name}0042]Refused`]),
  ["AS4", ["EBMS:0004 in the answer", "EBMS:0301 in the answer"]],
  ["SAP HANA", ["SAP DBTech JDBC: [258]: no access", "SAP DBTech JDBC: [10]: no access"]],
  ["ABAP", ["Message 016 of class M7 type E", "Message 021 of class M7 type E", "Message 016 of class F5 type E"]],
  ["ABAP, by a partner", ["016 of class /ACME/M7", "021 of class /ACME/M7"].map((text) => `Message ${text} type E`)],
  ...each(["Message no. ", "Message no ", "Meldungsnr. ", "Mesaj no: ", "message number 021 of class "], (words) =>
    ["M7021", "M7022", "0K021", "0K022", `${x(20)}021`, `${x(20)}022`].map(
      (message) => `Posting failed. ${words}${message}`,
    ),
  ),
  ...each(
    [
      ...[
        "<ID>M7</ID><NUMBER>021</NUMBER>",
        "<ID>00</ID><NUMBER>021</NUMBER>",
        "<ID>/ACME/SD</ID>\n  <NUMBER>021</NUMBER>",
      ],
      ...["<MSGID>M7</MSGID><MSGNO>021</MSGNO>", "<MSGID>M7</MSGID><MSGNR>021</MSGNR>", '"ID":"M7","NUMBER":"021"'],
      ...['"ID" : "M7" , "NUMBER" : "021"', '"MSGID":"M7","MSGNO":421', String.raw`\"ID\":\"M7\",\"NUMBER\":\"021\"`],
    ],
    (fields) => [fields, fields.replace("21", "22")].map((text) => `E ${text} Refused`),
  ),
  ...each(["<TypeID>021(M7)</TypeID>", '"TypeID":"021(/ACME/SD)"'], (field) =>
    [field, field.replace("21", "22")].map((text) => `<Item>${text}<Note>Refused</Note></Item>`),
  ),
  ["LDAP", ["[LDAP: error code 32 - refused]", "[LDAP: error code 49 - refused]"]],
  ["Active Directory", ["52e", "532", "775"].map((data) => `AcceptSecurityContext error, data ${data}, v4563`)],
  [
    "SFTP",
    ["Cannot store file: /out/a.xml, cause: 4: /out/a.xml", "Cannot store file: /out/a.xml, cause: 3: /out/a.xml"],
  ],
  ["SFTP, in a stack", ["Caused by: 4: /out/a.xml", "Caused by: 2: /out/a.xml"]],
  [
    "SFTP, by the exception",
    ["com.jcraft.jsch.SftpException: 4: refused", "com.jcraft.jsch.SftpException: 2: refused"],
  ],

  // A name made of words and numbers is no ID, and a code can stand at its end
  ["constants", ["Error: AUTHENTICATION_FAILED_401", "Error: SERVICE_UNAVAILABLE_503"]],
  ["constants with a status", ["Reported: UPSTREAM_ERROR_503", "Reported: UPSTREAM_ERROR_504"]],
  ["constants with a code", ["Reported: DB_ERROR_CODE_12", "Reported: DB_ERROR_CODE_17"]],
  ["constants with HTTP", ["Reported: HTTP_STATUS_CODE_401", "Reported: HTTP_STATUS_CODE_503"]],
  ["files", ["Cannot parse orders_20270102_043454.xml", "Cannot parse invoices_20270102_043454.xml"]],
  ["endpoints", ["No consumer on direct:IF0012_Order_Outbound", "No consumer on direct:IF0012_Invoice_Outbound"]],
  ["flows", ["Replicate_Material_from_S4_to_C4C_v2 is stopped", "Replicate_Customer_from_S4_to_C4C_v2 is stopped"]],
  ["systems", ["S4HCLNT100_DEVELOPMENT is unknown", "S4HCLNT100_PRODUCTION is unknown"]],
  [
    "flows in one word",
    ["IF0012OrderOutbound", "IF0012InvoiceOutbound", "IF0012SAPOrders2"].map((id) => `No flow ${id}`),
  ],
  ["flows with a provider", ["IF_0012_3PL_Order_Outbound", "IF_0012_4PL_Order_Inbound"].map((id) => `No flow ${id}`)],
  [
    "mappings of EDIFACT",
    ["ORDERS_D96A_to_ORDERS05", "INVOIC_D96A_to_INVOIC02", "DESADV_D01B_to_DELVRY07"].map((id) => `No map EDI_${id}`),
  ],
  ["short names", ["Mapping of ACME-A failed", "Mapping of ACME-B failed"]],
  ...each([..."0123456789"], (digit) =>
    ["Order", "Invoice"].map((kind) => `Flow Step${digit}Mapping_${kind}_0815_V${digit}B failed`),
  ),
  ...each(
    [
      ...["OrderReplicationS4HANA2SFDCv2", "OrderFromS4HANAToC4CAndMDG2", "ERP2S4HANAOrderReplicationV2"],
      ...["I0815Orders2CRM_V2", "EDI850InboundOrders2S4HANA", "X12850OrdersInbound", "S4H100OrderIn_V001"],
      ...["Int001B_Order_Create_01", "iFlow_Z9_Order_1A_2B_3C", "Order_Delta_15Min_V12", "4PL_Order_Outbound_001"],
      ...["OrderEvery10MinutesV12x", "2WayMatchOrder_2027_01"],
    ],
    (name) => [name, name.replace("Order", "Invoice")].map((id) => `Flow ${id} failed`),
  ),

  // No ID, whatever it looks like
  ...each(["Session ID:", "Correlation ID:", "requestId=", '{"traceId":'], (name) =>
    ["missing", "invalid", "expired"].map((reason) => `Refused, ${name} ${reason}`),
  ),
  [
    "a path in XML",
    ["/Order/Header/OrderType='ZOR'", "/Invoice/Header/InvoiceType='ZOR'", "/ORDERS05/IDOC/E1EDK01/BSART='ZOR'"].map(
      (path) => `Invalid xpath: ${path}`,
    ),
  ],
  ["a client", ["Client name: ACME is not registered", "Client name: GLOBEX is not registered"]],
  ...each(["|", ";", ",", "&", " "], (mark) => statuses((status) => `requestId=abcdef4711${mark}status=${status}`)),
];

const GUIDS = ["AGc1wXyZ_0123456789abcdefghi", "AGd7kLmN_zyxwvutsrqponmlkjih"];
const ZONES = ["CET CEST", "EET EEST", "WET WEST", "MEZ MESZ", "GMT BST", "EST EDT", "CST CDT", "MST MDT", "PST PDT"];

/** One error each: the texts differ in what changes from one occurrence to the next. */
export const SAME: readonly Group[] = [
  // How long, how many, which one
  ["a duration", ["No answer within 1500 ms", "No answer within 60000 ms", "No answer within 87 ms"]],
  ["attempts", ["Attempt 1 of 5 failed", "Attempt 2 of 5 failed"]],
  ["attempts in words", ["1st", "2nd", "3rd", "12th"].map((attempt) => `The ${attempt} attempt failed`)],
  ["an item", ["Quantity is missing in item 10", "Quantity is missing in item 000030"]],
  [
    "items",
    ["000010, 000020", "000010, 000020, 000030", "000010", "000010 and 000020"].map((n) => `Items ${n} are wrong`),
  ],
  [
    "items in quotes",
    ["Orders '4711', '4712' are locked", "Orders '4711' are locked", "Orders '1', '2' or '3' are locked"],
  ],
  ["items with a prefix", ["Orders PO-4711, PO-4712 are locked", "Orders PO-1; PO-2; PO-3 are locked"]],
  ["items, in German", ["Positionen 10 und 20 fehlen", "Positionen 10, 20 oder 30 fehlen"]],
  ["items, in Turkish", ["Kalemler 10 ve 20 eksik", "Kalemler 10, 20 veya 30 eksik"]],
  ["items, with a comma before the last", ["Items 10, 20, and 30 fail", "Items 10, 20, or 30 fail", "Items 10 fail"]],
  ["items, with a comma, in German", ["Positionen 10, 20, und 30 fehlen", "Positionen 10, 20, oder 30 fehlen"]],
  ...each(["&", "/", "|", "-", "sowie", "bzw.", "ile"], (word) => [`Items 10 ${word} 20 fail`, "Items 10 fail"]),
  ["items below each other", ["Unknown items:\n10", "Unknown items:\n10\n20\n30"]],
  ["items below each other, with a mark", ["Unknown items:\n- 10", "Unknown items:\n- 10\n- 20\n- 30"]],
  ...each(["[@]", "(@)", "{@}", '"@"', "'@'", "<@>", String.raw`\"@\"`, "@: refused", "@!", "@?"], (text) =>
    ["10", "10, 20", "10, 20, 30"].map((list) => `Locked items ${text.replace("@", list)}`),
  ),
  ...each(
    [...['"@"', "'PO-@'", "@/4711", '{"id":@}', "erp.acme.example/10.0.0.@"], "my300123.s4hana.ondemand.com/10.0.0.@"],
    (item) =>
      [[1], [1, 2], [1, 2, 3]].map((list) => `Refused: [${list.map((n) => item.replace("@", `${n}`)).join(", ")}]`),
  ),
  ["an amount", ["1,234.56", "99.00", "7", "1 234,56", "12 345 678,90"].map((n) => `Amount ${n} exceeds the limit`)],
  ["an amount, in Swiss", ["1'234.56", "1’234’567.80", "99.00"].map((n) => `Amount ${n} exceeds the limit`)],
  ["a large amount of Java", ["1.234567E7", "9.99E12", "1.5E-5", "12.5"].map((n) => `Amount ${n} exceeds the limit`)],
  ...each(["@ EUR", "(@)", "[@]", '"@"', "'@'", "=@", ":@", ",@", "<Amount>@</Amount>", "@;", "@, refused"], (text) =>
    ["12.50", "-12.50", "12.50-"].map((n) => `The balance isn't zero: ${text.replace("@", n)}`),
  ),
  ...each(["KB", "MB", "GB", "TB"], (unit) =>
    [`10.5${unit}`, `12${unit}`].map((size) => `Message of ${size} is too big`),
  ),
  ["a percentage", ["Memory status 91% of the limit", "Memory status 97% of the limit"]],
  ["a percentage with a space", ["Memory status 91 % of the limit", "Memory status 97 % of the limit"]],
  ["a document", ["Order 4711 is locked", "Order 4500001234 is locked", "Order 450 is locked"]],
  ["a document, in German", ["Auftrag 4711 ist gesperrt", "Auftrag 503 ist gesperrt"]],
  ["a document, in Turkish", ["Sipariş 4711 kilitli", "Sipariş 503 kilitli"]],
  ["a place in a document", ["at [row,col]: [1,1234]", "at [row,col]: [12,7]"]],
  [
    "a place in an XML file",
    ["lineNumber: 1; columnNumber: 303; refused", "lineNumber: 450; columnNumber: 1; refused"],
  ],
  ["a place in a script", ["script1.groovy: 21: unable to resolve", "script1.groovy: 112: unable to resolve"]],
  ["a line of a stack", ["at com.acme.Mapping.run(Mapping.java:42)", "at com.acme.Mapping.run(Mapping.java:457)"]],
  ["a place of a parse error", ["Parse error 1234:12 near the end", "Parse error 987:3 near the end"]],
  ["an index", ["Index 5 out of bounds for length 5", "Index 12 out of bounds for length 3"]],
  ["an index in an exception", ["ArrayIndexOutOfBoundsException: 450", "ArrayIndexOutOfBoundsException: 503"]],
  ["an index and a text", ["StringIndexOutOfBoundsException: 5: short", "StringIndexOutOfBoundsException: 17: short"]],
  ["a retry", ["HTTP status 429, retry after 3 seconds", "HTTP status 429, retry after 30 seconds"]],
  ["a code and a document", ["Error code 12: order 4711", "Error code 12: order 4500001234"]],

  // Words like those of a code, with a number that is none
  ...each(
    [
      ...[
        "Company code",
        "Postal code",
        "Country code:",
        "Access code",
        "Material code",
        "Product code",
        "Default code",
      ],
      ...["Secret code", "Malzeme kodu", "Ücret kodu", "Ticaret kodu"],
    ],
    (name) => [`${name} 1000 is wrong`, `${name} 2000 is wrong`],
  ),
  ["a code in one word, in German", ["Materialcode 4711 ist falsch", "Materialcode 4712 ist falsch"]],
  ["a code behind a dotless i", ["Satıcı kodu 4711 yanlış", "Satıcı kodu 4712 yanlış"]],
  ...each(
    [
      ...["Product with code 12 not found", "No customer with code 12", "The plant with the code 12 is closed"],
      ...["Country has code 12 in SAP", "The code 12 is unknown", "Customer sent code 1201"],
      ...["Produkt mit Code 12 fehlt", "Das Werk hat den Code 12", "Kunde mit dem Code 12 wurde abgelehnt"],
    ],
    (text) => [text, text.replace("12", "17"), text.replace("12", "4711")],
  ),
  ...each(["Product with code 417 not found", "The code 417 is unknown", "Kunde mit dem Code 417 fehlt"], (text) => [
    ...[text, text.replace("417", "512"), text.replace("417", "12")],
  ]),
  ["a supplier", ["Vendor code 0000100234 is blocked", "Vendor code 0000100235 is blocked"]],
  ["a supplier in JSON", ['{"vendorCode":"100234"}', '{"vendorCode":"100235"}']],
  ...each(["code", "kod", "errorCode"], (name) =>
    ["4711", "4712"].map((n) => `No answer from https://erp.acme.example/${name}/${n}`),
  ),
  ["a long code", ["Vendor V-1 (Code 300417) is blocked", "Vendor V-2 (Code 300418) is blocked"]],
  ["an error and a document", ["Error: 4711 doesn't exist", "Error: 503 doesn't exist", "Error: 450 doesn't exist"]],
  ["the number of an error in a list", ["Error 1: quantity is missing", "Error 12: quantity is missing"]],
  ["a number of errors", ["12 errors found", "503 errors found"]],
  ["a number of errors, in German", ["450 Fehler gefunden", "503 Fehler gefunden"]],
  ["a number of errors, in Turkish", ["450 hata bulundu", "503 hata bulundu"]],
  ["a number of error codes, in Turkish", ["17 hata kodu bulundu", "42 hata kodu bulundu"]],
  ["a document with a number, in Turkish", ["4711 numaralı sipariş yok", "4712 numaralı sipariş yok"]],
  ...each(["message", "record", "entries", "item", "line", "row", "document"], (word) => [
    ...["450", "503"].map((n) => `${n} error ${word} skipped`),
  ]),
  ["records with errors", ["Processed: 512, Failed: 450", "Processed: 12, Failed: 503"]],
  ["a step", ["Status 3 of 12 steps", "Status 4 of 12 steps"]],
  ["a step, in German", ["Status 3 von 12 Schritten", "Status 4 von 12 Schritten"]],
  ["a late step, in German", ["Status 417 von 1000 Schritten", "Status 512 von 1000 Schritten"]],
  ["the length of an answer", ["(expected: 1000; received: 417)", "(expected: 2000; received: 512)"]],
  ...each(["12/2026", "12-2026", "12.2026", "12,2026", "12:2026"], (period) =>
    [period, period.replace("12", "01")].map((text) => `Period status ${text} is closed`),
  ),
  ...each(
    [
      ...["records", "rows", "items", "lines", "entries", "documents", "orders", "messages", "files", "errors"],
      ...["warnings", "attempts", "times", "pieces", "days", "hours", "minutes", "seconds", "bytes", "ms"],
      ...["Zeilen", "Sätze", "Saetze", "Datensätze", "Datensätzen", "Positionen", "Belege", "Nachrichten", "Dateien"],
      ...["Warnungen", "Stück", "Stueck", "Stunden", "Minuten", "Sekunden"],
      ...["satır", "satir", "kayıt", "kayit", "adet", "belge", "dosya", "mesaj", "dakika", "saniye"],
    ],
    (word) => ["12", "450", "1234"].map((n) => `Status: ${n} ${word}`),
  ),
  ...each(
    ["failed", "processed, 7 failed", "invoices sent", "Aufträge verarbeitet", "Fehler", "hata", "sipariş işlendi"],
    (words) => ["3", "12"].map((n) => `Status: ${n} ${words}`),
  ),
  ["an error and a count", ["Error 1800 rows are missing", "Error 1900 rows are missing"]],
  ...each(["Anzahl Fehler:", "Toplam hata:", "Items per call:", "Zeilen pro Request:", "Anzahl Fehler"], (words) =>
    ["417", "1311"].map((n) => `${words} ${n}`),
  ),
  ...each(
    [
      ...["Records rejected: 417", "Records read: 1000, records rejected: 417", "Total failed: 417"],
      ...["Belege abgelehnt: 417", "Gesamt abgelehnt: 417", "Anzahl fehlgeschlagen: 417"],
      ...["Kayıtlar reddedildi: 417", "Kayitlar reddedildi: 417", "Toplam başarısız: 417"],
    ],
    (text) => [text, text.replace("417", "512")],
  ),
  // Not a status, because the next one is a count as well
  ...each(
    [
      ...[
        "Records failed: 417\nRecords ok: 12",
        "Rows returned: 417, rows read: 1000",
        "Items received: 417; items left: 3",
      ],
      ...[
        "Lines failed: 417 | Lines ok: 12",
        "Entries failed: 417\nEntries read: 1000",
        "Files failed:417\nFiles ok:12",
      ],
      ...["Documents failed: 417\nDocuments posted = 12", "Orders failed: 417\nOrders sent: 12\nThe end"],
      ...["Records failed: 417\nRecords ok: 12345\nRecords total: 13762", "Error: 417\nWarnings: 3."],
      ...["Error: 417\nMessages sent: 12, all to ACME", "Error: 417\nWarning: 3", "Error: 417\nWarnings: 3; the end"],
      ...["Received: 417\nSent: 3 | The end", "Calls failed: 417, ok: 12", "Calls failed: 417\nTotal: 1000"],
      ...["Calls failed: 417, processed: 12", "Calls failed: 417, skipped: 12", "Fehler: 417\nZeilen ok: 12"],
      ...["Fehler: 417\nDatensätze geprüft: 12", "Fehler: 417\nSätze ok: 12", "Fehler: 417\nSaetzen ok: 12"],
      ...["Fehler: 417\nPositionen ok: 12", "Fehler: 417\nBelege gebucht: 12", "Fehler: 417\nNachrichten ok: 12"],
      ...["Fehler: 417\nDateien ok: 12", "Fehler: 417\nWarnungen: 3", "Fehler: 417, gesamt: 1000"],
      ...["Fehler: 417, gesendet: 12", "Fehler: 417, verarbeitet: 12", "Hata: 417\nUyarı: 3", "Hata: 417\nUyari: 3"],
      ...["Hata: 417, toplam: 1000", "Hata: 417, başarılı: 12", "Hata: 417, basarili: 12"],
    ],
    (text) => [text, text.replace("417", "512"), text.replace("417", "1311")],
  ),
  ...each(
    [
      ...["Invalid plan code 417", "No such company code 417", "Ingot 417 is blocked", "No answer from Schmit 417"],
      ...["Order with 417 details"],
    ],
    (text) => [text, text.replace("417", "512")],
  ),
  ["a code for a consent", ["Missing consent code 12", "Missing consent code 17"]],
  // The next line has a word that makes a number a code, but this one isn't meant
  ...each(
    ["Order: 417\nError: Customer is locked", "Plant 417\nStatus: closed", "Records read: 417\nError"],
    (text) => [...[text, text.replace("417", "512")]],
  ),
  ["a count out of another, in German", ["Lieferung mit 417 von 1000 Teilen", "Lieferung mit 512 von 1000 Teilen"]],
  ["a count that came back", ["Service returned 450 rows", "Service returned 512 rows"]],
  ["a count that failed", ["Processing failed: 450 of 512 items", "Processing failed: 503 of 512 items"]],
  ["a count with a noun", ["Can't send mail: 450 recipients", "Can't send mail: 512 recipients"]],
  ...each(
    [
      ...["Order with 417 is blocked", "Customer with 417 was deleted", "Error: 417 is not a valid value"],
      ...["Token: 417 has expired", "Position mit 417 wurde gelöscht", "Meldung: 417 ist gesperrt"],
    ],
    (text) => [text, text.replace("417", "512")],
  ),
  ["a count behind with", ["The script exited with 12 warnings", "The script exited with 7 warnings"]],
  ["a count of answers", ["Answered with 1500 rows", "Answered with 1700 rows"]],
  [
    "the time of an answer",
    ["Response 610 ms, allowed 500 ms", "Response 1512 ms, allowed 500 ms"].map((t) => `Slow: ${t}`),
  ],
  ["a reason and a count", ["Reason: 450 rows are missing", "Reason: 12 rows are missing"]],
  ["a reason and a document", ["Reason: A4711 is locked", "Reason: A4712 is locked"]],
  ...each(["is locked", "was locked", "not found", "cannot be posted", "ist gesperrt", "wurde gesperrt"], (rest) =>
    ["4711", "4712"].map((document) => `Reason: ${document} ${rest}`),
  ),
  ["an item and an amount", ["Position 450 4.123.456,00 EUR", "Position 503 5.123.456,00 EUR"]],
  ["a count behind HTTP", ["HTTP pool has 200 connections", "HTTP pool has 150 connections"]],
  ["a setting of HTTP", ["httpPort 443 is closed", "httpPort 503 is closed"]],
  ["a colon behind a count", ["Records processed: 12: see the log", "Records processed: 7: see the log"]],
  ["a program", ["Script it-5f3a9c12 has stopped", "Script it-b7d10e4a has stopped"]],

  // Addresses and IDs
  ["an IPv4 address", ["Connection to 10.0.0.1 refused", "Connection to 192.168.1.10 refused"]],
  ["an IPv4 or an IPv6 address", ["18.156.1.2:443", "2001:db8:1f:2b:1:2:3:4:443"].map((a) => `erp.acme.example/${a}`)],
  ["an IPv6 address", ["[2001:db8:1f:2b::7]:443", "[2001:db8::a1b2:c3]:8443"].map((a) => `Connection to ${a} refused`)],
  [
    "an IPv6 address and a port without brackets",
    ["2a05:d018:71e:9a5:18c:2b:3c:4d:52714", "a:b:0:0:0:0:0:1:52714", "0:0:0:0:0:0:0:1:443", "10.0.0.1:52714"].map(
      (a) => `No answer from /${a}`,
    ),
  ],
  [
    "an IPv6 address with something like a time",
    ["2001:db8:71e:9a5:18c:2b:3c:4d", "2001:db8:5:18:8c:22:30:4d", "fe80::1", "fe80::a1b2", "0:39fc:2:4:5:b:7:c"].map(
      (a) => `No route to ${a}`,
    ),
  ],
  ["an address with HTTP", ["No route to http://192.168.1.10/orders", "No route to http://172.16.1.9/orders"]],
  ["a port", ["erp.acme.example:443 refused", "erp.acme.example:8443 refused"]],
  ["the version of HTTP", ["Unexpected answer HTTP/1.1 503", "Unexpected answer HTTP/2 503"]],
  ["a message GUID", GUIDS.map((id) => `HTTP 503, the MPL ID for the failed message is : ${id}`)],
  ["a code and a message GUID", GUIDS.map((id) => `Error code 12 in message ${id}`)],
  [
    "a UUID",
    [
      ...["4bf92f35-77b3-4da6-a3ce-929d0e0e4736", "fe12ab34-00aa-4bcd-9eff-0123456789ab"],
      ...["abcdefab-1234-5678-9012-abcdefabcdef", "ABCDEFAB-1234-5678-9012-ABCDEFABCDEF"],
    ].map((id) => `Lost ${id}`),
  ],
  [
    "an IBAN",
    [
      ...["DE02120300000000202051", "AT611904300234573201", "TR330006100519786457841326", "NO9386011117947"],
      ...["GB29NWBK60161331926819", "MT84MALT011000012345MTLCAST001S"],
    ].map((iban) => `IBAN ${iban} is wrong`),
  ],
  [
    "an ID of AWS",
    [
      "vlR7PnpV2Ce81l0PRw6jlUpck7Jo5ZsQ/ryTjKlc5aLWGVHPZLj5NeC6qMa0emYBDXOo6QBU0Wo=",
      "qX3+bTzLkWmNcVdFgHjKpRsTuYvXaZbCdEfGhIjKlMnOpQrStUvWxYzAbCdEf==",
    ].map((id) => `Status Code: 403; Error Code: AccessDenied; Host: ${id}; Proxy: null`),
  ],
  ...each(
    ["Request ID", "requestId", "X-Request-Id", "correlation_id", "traceId", "TransactionID", "SessionId"],
    (name) => [
      ...["ZKAQWJXRVXTPNMMA", "kZbQxWvRt.YpLm/NcV+dFg=", "0HMVD9D2K3K4L:0000001A", "|5f3a9c12.1", "4711"].map(
        (id) => `Refused (${name}: ${id})`,
      ),
    ],
  ),
  ...each([..."_./+-"], (mark) =>
    [`abcd${mark}efgh1`, `abcdefgh${mark}ijklmnop`, "4711ab"].map((id) => `Refused (requestId: ${id})`),
  ),
  ...each(["_", "/", "+", "-", "=", "=="], (mark) =>
    [`abcd1234${mark}`, "abcd1234"].map((id) => `Refused (requestId: ${id})`),
  ),
  [
    "a JSON Web Token",
    ["eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl", "eyJpZCI6Ij8-In.eyJ_dWI-Ij8.Zmlyc3Qtc2ln_-A"].map(
      (token) => `Access token expired: ${token}`,
    ),
  ],
  ...each(['"@":"#"', "'@': '#'", "@=#", "<@>#</@>", String.raw`\"@\":\"#\"`], (text) =>
    ["ZKAQWJXRVXTPNMMA", "kZbQxWvRtYpLmNcVdFg"].map((id) => text.replaceAll("@", "requestId").replace("#", id)),
  ),
  [
    "Akamai",
    [
      ...["Reference #18.5e3d1702.1735793694.1a2b3c4", "Reference #9.a1b2c3d4.1735793695.deadbeef"],
      "Reference&#32;&#35;18&#46;5e3d1702&#46;1735793694&#46;1a2b3c4",
    ].map((text) => `Access Denied. ${text}.`),
  ],
  [
    "Microsoft 365",
    [
      ...["FR0P281CA0123.DEUP281.PROD.OUTLOOK.COM", "AM0PR02CA0097.eurprd02.prod.outlook.com"],
      ...["AM0PR01CA0123.eurprd01.prod.exchangelabs.com", "VE1EUR01FT009.eop-EUR01.prod.protection.outlook.com"],
      "SN6PR01CA0012.prod.exchangelabs.com",
    ].map((host) => `Refused [${host}]`),
  ],
  [
    "Microsoft 365 in front",
    ["FR0P281CA0123.DEUP281.PROD.OUTLOOK.COM: refused", "AM0PR02CA0097.eurprd02.prod.outlook.com: refused"],
  ],
  [
    "the diagnosis of Microsoft 365",
    ["0.35250:0A00CF84, 1.36674:0A000000", "16.55847:EE0F0000, 17.43559:000000009400000000000000, 20.52:000F578B"].map(
      (numbers) => `Refused; [BeginDiagnosticData]Denied. ${numbers}[EndDiagnosticData]`,
    ),
  ],
  ["Salesforce", ["0015g00000XyZab", "a0B5g000001AbCd", "0015g00000XyZabAAC"].map((id) => `Record ${id} is locked`)],
  ["Gmail", ["a640c23a62f3a-4e5f6a7b8c9sm12345678f8f.12", "q12sm1234567wmj.25"].map((id) => `Refused. ${id} - gsmtp`)],
  [
    "a broker of Solace",
    ["acme-it1/1/#000a0001/qWeRtY", "acme-it2/27/#000b0017/ZxCvBn12"].map(
      (name) => `Lost (Client name: ${name} Local addr)`,
    ),
  ],
  ["a token", ["dGhpc2lz_YW4x-MjM0NTY3", "aB3dE5fG7hI9jK1lM3nO5p"].map((id) => `Lost ${id}`)],
  ["a short ID", ["5f3a9c12", "b7d10e4a", "0c9d8e7f"].map((id) => `Request ${id} failed`)],
  ["an exchange of Camel", ["Exchange[ID-a1-1735793694000-0-1]", "Exchange[ID-a1-1735793694001-0-3712]"]],
  ["a pod", ["it-worker-6d5f8b7c9d-x2x4z has stopped", "it-worker-7c9d6d5f8b-k4q7m has stopped"]],
  ["a thread", ["hz.client_12.event-3 stopped", "hz.client_7.event-1 stopped"]],
  [
    "an object of Java",
    ["6d06d69c", "1a2b3c4d"].map((id) => `Cannot convert java.io.ByteArrayInputStream@${id} to a text`),
  ],
  ["a class loader", ["4b1210ee", "61bbe9ba"].map((id) => `com.acme.Key of loader com.acme.Loader @${id}; refused`)],
  ["a lambda", ["14/0x0000000800c03000", "27/0x00007f1a8c0a2b40"].map((id) => `com.acme.Flow$$Lambda$${id} failed`)],
  ["a character in hexadecimal digits", ["(Unicode: 0x1f)", "(Unicode: 0x0)", "(Unicode: 0xb)"]],
  ["a mark behind an at sign", ["No value@ line 21 in script1", "No value@ line 112 in script1"]],
  ["a file with a date", ["orders_20270102_043454.xml", "orders_20261231_235959.xml"]],

  // Times
  ["a time", ["2026-12-24T10:11:12Z", "2026-12-24T10:11:12.345+01:00", "2027-01-02 01:02:03"].map((t) => `Lock: ${t}`)],
  ["a line of a log", ["ERROR 2026-12-24 10:11:12,345 refused", "ERROR 2027-01-02 01:02:03,004 refused"]],
  ["a date", ["Reason: 2026-12-24 is a holiday", "Reason: 2027-01-01 is a holiday"]],
  ["a status and a date", ["Status 2026-12-24: closed", "Status 2027-01-02: closed"]],
  ["a duration of ISO 8601", ["PT30S", "PT1M30S", "PT1H2M3.5S", "P1DT2H"].map((time) => `No answer within ${time}`)],
  ["a duration of Go", ["30s", "250ms", "1m30s", "1h2m3.5s", "2h"].map((time) => `No answer within ${time}`)],
  [
    "a time with half a day",
    ["10:11 AM", "10:11:12 pm", "1:02 am", "1:02PM", "10:11 a.m.", "1:02 P.M."].map((time) => `Locked since ${time}`),
  ],
  ["a time with a zone", ["10:11:12 UTC", "01:02:03 CET"].map((time) => `Locked since ${time}`)],
  [
    "a time with a zone below it",
    ["2027-01-04 10:11:12\nCET", "2027-07-05 01:02\nCEST"].map((t) => `Locked since ${t}`),
  ],
  ["an offset", ["Locked since 10:11:12 GMT+01:00", "Locked since 01:02:03 GMT+01:00"]],
  ...each(ZONES, (zones) =>
    zones.split(" ").map((zone, n) => `Expired at ${["Fri Dec 25 12:00:00", "Sun Jun 27 09:30:00"][n]} ${zone} 2026`),
  ),
  ...each(
    [
      ...["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November"],
      ...["December", "Jan", "Feb", "Mar", "Apr", "Jun", "Jul", "Aug", "Sep", "Sept", "Oct", "Nov", "Dec"],
    ],
    (month) => [
      `Expired: 25 ${month} 2026`,
      `Expired: ${month} 2, 2027`,
      `Expired: ${month} 1st, 2027`,
      "Expired: 2027-01-04",
    ],
  ),
  ...each(
    [
      ...[
        "Januar",
        "Februar",
        "März",
        "Mai",
        "Juni",
        "Juli",
        "Oktober",
        "Dezember",
        "Jänner",
        "Feber",
        "Febr.",
        "Mär.",
        "Mrz.",
        "Okt.",
        "Dez.",
      ],
    ],
    (month) => [`Am 25. ${month} 2026 abgelaufen`, "Am 2. April 2027 abgelaufen", "Am 1.4.2027 abgelaufen"],
  ),
  ...each(
    [
      ...["Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"],
      ...["Oca", "Şub", "Nis", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"],
    ],
    (month) => ["2 Ocak 2027 tarihinde doldu", `25 ${month} 2026 tarihinde doldu`],
  ),
  ...each(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"], (month) => [
    ...[`Expired on 31-${month}-26`, "Expired on 1-Jan-2027"],
  ]),
  [
    "a date in capitals",
    [
      ...["4 OCAK 2027", "24 ARALIK 2026", "5 NİSAN 2026", "6 MAYIS 2026", "7 HAZİRAN 2026", "8 EKİM 2026"],
      ...["9 KASIM 2026", "4. JANUAR 2027", "24 DECEMBER 2026", "04/Jan/2027", "24. dez. 2026", "4 May 1999"],
    ].map((day) => `Locked: ${day}`),
  ],
  ["the time of a web server", ["04/Jan/2027:10:11:12 +0000", "24/Dec/2026:01:02:03 +0100"].map((t) => `Denied: ${t}`)],
  ...each(["January", "May", "Dec", "Januar", "Mai", "Dez", "Ocak", "Şubat", "JAN"], (month) => [
    ...[`Period ${month} 2027 is closed`, `Period ${month}-1999 is closed`, "Period 2027 is closed"],
  ]),
  ["a month with a dot", ["Locked until Jan. 4, 2027", "Locked until Dec. 24, 2026"]],
  [
    "a day without its year",
    ["2026-12-24", "24. Dez.", "1st January", "2nd February", "3rd March", "24th December"].map(
      (day) => `Locked on ${day} for hours`,
    ),
  ],
  [
    "a day with its ending",
    ["1st January", "2nd February", "3rd March", "24th December", "4th of May"].map((d) => `Expired on ${d} 2026`),
  ],
  ...each(
    [
      ...["Mon", "Tue", "Tues", "Wed", "Thu", "Thurs", "Fri", "Sat", "Sun"],
      ...["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"],
    ],
    (day) => [`Expired on ${day}, 4 Jan 2027`, `Expired on ${day} 01/04/2027`, "Expired on 2027-01-04"],
  ),
  ...each(
    [
      ...["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonnabend", "Sonntag"],
      ...["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So", "Mo."],
    ],
    (day) => [
      ...[`Gesperrt seit ${day}, 4. Januar 2027`, `Gesperrt seit ${day}, 04.01.2027`, "Gesperrt seit 04.01.2027"],
      `Gesperrt seit ${day}, den 4. Januar 2027`,
    ],
  ),
  ...each(TURKISH_DAYS, (day) => [
    ...[`Kilit: 4 Ocak 2027 ${day}`, `Kilit: 04.01.2027 ${day}`, `Kilit: ${day}, 4 Ocak 2027`, "Kilit: 04.01.2027"],
  ]),
];

/** Texts that stay as they are. Each has a mark, a word or a length at a border of a rule. */
export const UNCHANGED: readonly string[] = [
  // At most six marks before a code, which can have several parts and a digit after up to 40 characters
  'Error code =>(["12',
  '{"code":"MM/021"}',
  ...["BC.12", "BC.M/12", "BC.M-12", `${x(40)}1`, "12345"].map((code) => `Error code: ${code}`),
  ...["reason-code 12", "hata_kodu 12", "hata-kodu 12", "hatakodu 12", "hata kod 12", "Kodu: 12", "Code: 12345"],
  ...["sql_state 12", "sql-state 12", "error_number 12", "hata no 12", "Fehler-Nr 12", "Lesefehler 1205"],
  ...["Status: 5", "RC = 8", "RC 1234", "Status 503 of the target server", "Error 1205 filesystem is full"],
  ...["vendor_code 1403", "vendor-code 1403"],
  // The status of an answer, with nothing behind it that it could count
  ...["503.", "503, then stopped", "503: stopped", "(503)", "[503]", "'503'", '"503"', "- 503", '("503")'].map(
    (status) => `Price service returned ${status}`,
  ),
  ...["(1163)", "[1163]", "'1163'", '"1163"', "- 1163", "204"].map((code) => `Response ${code}`),
  ...['Response: ("1163")', 'Returned: ("503")'],
  ...["HTTP-Response: 204", "HTTP response 204", "HTTP return: 204", "HTTP response status code error: 204"].map(
    (status) => `${status} No Content`,
  ),
  "HTTP 401.12 refused",
  ...[`Index${x(31)}Exception: 450`, `Index${x(31)}Exception: 4: x`],
  // The status of an IDoc: up to three marks between the words, and six behind them
  ...["IDoc - status 51 Document", "IDocStatus 51 Document", 'IDoc status => ["51 Document'],
  // Turkish, mail, programs, banks, queues and files
  `SMTP${x(20)}Exception: 554 Refused`,
  ...["12345 hata koduyla bitti", "7 hata koduyla bitti"],
  ...["Refused: 421 4.7.0", "Refused: 550 5.123.123", "Exit value: 1", "Exited with (1)", "Exit value: (1)"],
  ...['"AM04"', "'AM04'", "(AM04)", "[AM04]", "=AM04", '=>[("AM04', '"2035"', "(2035)", "[2035]", "=2035"].map(
    (code) => `Refused, reason ${code}`,
  ),
  ...[String.raw`\"reason\":\"AM04\"`, String.raw`\"reason\":\"2035\"`, "<reason>2035</reason>", "Reason: 2035"],
  ...['Reason =>[("2035', "Reason 7", "cause: 550: /out"],
  // No IDs, times or addresses
  ...["AFlowThatReplicatesMaterialsToAll", "AFlowThatReplicatesMaterials-Daily", "A-AFlowThatReplicatesMaterials"],
  ...["No route to the GMT server", "Country PT is unknown", "Request deadbeef failed", "Step a:b:c:d failed"],
  ...["orders@bee", "orders@cafe.example", "orders@cafeteria", "orders@cafe-bar", "orders@cafe@home"],
  "orders@deadbeefa",
  ...["noNamespaceSchemaLocation", "ACME_ORDERS_MAX_ATTEMPTS"].map((name) => `Value ${name}="on" is unknown`),
  // An ID behind such a name has a digit or is long, and one in Base64 has a digit
  ...[String.raw`{\"traceId\" : \"ab-cd-ef\"}`, "Session ID: abcdefghijklmno"],
  "Key abcdefghij+/klmnopqrst= is unknown",
  "Client name: ACME is missing in /etc/acme",
  "Refused by prod.outlook.com",
  ...["MonkeyJar.acme.Example", "big-eyJar.acme.Example"].map((name) => `Class ${name} is missing`),
  "INVALID_SESSION_ID: Invalid Session ID found in SessionHeader",
];

/** Texts and what is left of them. Here the numbers go, just beyond the borders of the rules. */
export const CHANGED: ReadonlyArray<readonly [text: string, pattern: string]> = [
  [`Error code =>(["'12`, `Error code =>(["'#`],
  [`Error code: ${x(41)}1`, `Error code: ${x(41)}#`],
  ["EAN13 code 4711 is unknown", "EAN# code # is unknown"],
  ["Data code 12 is unknown", "Data code # is unknown"],
  ["Auftrag Code 4711 abgebrochen", "Auftrag Code # abgebrochen"],
  [`<code a="1" b"2">401</code>`, `<code a="#" b"#">#</code>`],
  ["<code a='1' b'2'>401</code>", "<code a='#' b'#'>#</code>"],
  ["Error node-12 is down, host aurora-12345 is down", "Error node-# is down, host aurora-# is down"],
  ["The data status of 4711 is unknown", "The data status of # is unknown"],
  ["Limit: 503, PriceResponse-1163: broken", "Limit: #, PriceResponse-#: broken"],
  ["Worker w503 error", "Worker w# error"],
  ["Open : 443 : https", "Open : # : https"],
  ["material_code 12 and material-code 12", "material_code # and material-code #"],
  ["Code MAT300417, Code M/300417", "Code MAT#, Code M/#"],
  ["Code M_300417, Code M-300417", "Code M_#, Code M-#"],
  ["Status 12345", "Status #"],
  ["Status 401.5, status 401,5 and status 401:5", "Status #, status # and status #"],
  ["Status 401/5, status 401-5, status 401 % and status 401%", "Status #/#, status #-#, status # % and status #%"],
  ["IDoc status51 Document, IDoc: [ status 51 Document", "IDoc status# Document, IDoc: [ status # Document"],
  ["Status 3 of 7, status 3 of 12345, status 3 of 123456", "Status # of #, status # of #, status 3 of #"],
  ["Error 12, error 123456", "Error #, error #"],
  ["RC 12345, RC8, src: 12", "RC #, RC#, src: #"],
  ["Returned 450.5 kg, returned 450,5 kg", "Returned # kg, returned # kg"],
  ["Returned 450% more, returned 450/512 rows", "Returned #% more, returned #/# rows"],
  ["Returned 450 forms, returned 450:12", "Returned # forms, returned #"],
  ['Returned: (["503"]), returned503', 'Returned: (["#"]), returned#'],
  ['Response: (["1163"]), response1163', 'Response: (["#"]), response#'],
  ["Response: 12, response: 11635", "Response: #, response: #"],
  ["HTTP response status return code error: 204", "HTTP response status return code error: #"],
  ["HTTP 401.123 refused, HTTP 192.168.1.10 refused", "HTTP # refused, HTTP # refused"],
  ["HTTP 200,000 requests", "HTTP # requests"],
  [`IndexException: 450, Index${x(30)}Exception: 450`, `IndexException: #, Index${x(30)}Exception: #`],
  [`IndexException: 4: x, Index${x(30)}Exception: 4: x`, `IndexException: #: x, Index${x(30)}Exception: #: x`],
  ["123456 hata koduyla bitti", "# hata koduyla bitti"],
  ["Belge 4711 koduyla kaydedildi, kayıt 17 kodu ilerledi", "Belge # koduyla kaydedildi, kayıt # kodu ilerledi"],
  [
    `SMTP${x(21)}Exception: 554 Refused, SMTPException: 5541 x`,
    "SMTPxxxxxxxxxxxxxxxxxxxxxException: # Refused, SMTPException: # x",
  ],
  ["Refused: 550 5.1.1.2", "Refused: #"],
  ["Exited with 1234, exited with1", "Exited with #, exited with#"],
  ['Reason => [("AM04, reason => [("2035', 'Reason => [("AM#, reason => [("#'],
  ["Reason ABC04, rejectedAM04, reason 12345, reason2035", "Reason ABC#, rejectedAM#, reason #, reason#"],
  ["Refused : 302 : HTTP/1.1", "Refused : 302 : HTTP/#"],
  ["Message no. 4711, message no. M7021x, message no. M021", "Message no. #, message no. M#x, message no. M#"],
  [
    `Message no. ${x(21)}021, <MSGID>${x(21)}</MSGID><MSGNO>021</MSGNO>`,
    "Message no. xxxxxxxxxxxxxxxxxxxxx#, <MSGID>xxxxxxxxxxxxxxxxxxxxx</MSGID><MSGNO>#</MSGNO>",
  ],
  [
    "<ID>4711</ID><NUMBER>021</NUMBER>, <ID>M7</ID><NUMBER>0211</NUMBER>",
    "<ID>#</ID><NUMBER>#</NUMBER>, <ID>M#</ID><NUMBER>#</NUMBER>",
  ],
  ['"OID":"M7","NUMBER":"021"', '"OID":"M#","NUMBER":"#"'],
  [
    "<TypeID>0211(M7)</TypeID>, <TypeID>021(4711)</TypeID>, <ArtTypeID>021(M7)</ArtTypeID>",
    "<TypeID>#(M#)</TypeID>, <TypeID>#(#)</TypeID>, <ArtTypeID>#(M#)</ArtTypeID>",
  ],
  [
    "Message no: PO4500012345, message no. INV471100, Message no. XYZ12345, Message no. XYZ123456, message no. /ACME/PO45000123",
    "Message no: PO#, message no. INV#, Message no. XYZ12345, Message no. XYZ#, message no. /ACME/PO#",
  ],
  // A hexadecimal ID has at most 64 characters
  [`Flow ${"a2".repeat(32)}, flow ${"a2".repeat(32)}a`, "Flow #, flow a##"],
  ["<ID>M7</ID><TEXT>x</TEXT><NUMBER>021</NUMBER>", "<ID>M#</ID><TEXT>x</TEXT><NUMBER>#</NUMBER>"],
  ["Refused : 12 : HTTP/1.1, refused : 1234 : HTTP/1.1", "Refused : # : HTTP/#, refused : # : HTTP/#"],
  ["cause: 1234: /out, cause: 4:5", "cause: #: /out, cause: #"],
  // Names made of words and numbers, and IDs
  ["Queue Order2Cash_2024_0001 is full", "Queue Order#Cash_#_# is full"],
  ["Queue Order3cash_2024_0001 is full", "Queue # is full"],
  ["Queue orders__2024--0001_archive is full", "Queue orders__#--#_archive is full"],
  ["Flow B2B_ORDERS_INBOUND_850 failed", "Flow B#B_ORDERS_INBOUND_# failed"],
  ["Flow edi2xml_orders_0012 failed", "Flow edi#xml_orders_# failed"],
  ["Flow Step1Mapping_Order_0815 failed", "Flow Step#Mapping_Order_# failed"],
  ["Flow Step12345Mapping_Order_1 failed", "Flow Step#Mapping_Order_# failed"],
  ["Flow Step123456Mapping_Order_1 failed", "Flow # failed"],
  ["Order PO202612240001 is locked, order PO2026122400012 is locked", "Order PO# is locked, order # is locked"],
  ["Value oneVeryLongParameter2=on is unknown", "Value oneVeryLongParameter#=on is unknown"],
  ["Key a1bCDEFGHIJKLMNOPQR= is unknown", "Key a#bCDEFGHIJKLMNOPQR= is unknown"],
  ["Key a1bCDEFGHIJKLMNOPQRS== is unknown", "Key # is unknown"],
  ["Key ABCDEFGHIJKLMNOPQRS2== is unknown", "Key ABCDEFGHIJKLMNOPQRS#== is unknown"],
  [
    "Key AB_a1bCDEFGHIJKLMNOPQRS== is unknown, key a1bCDEFGHIJKLMNOPQRS=on",
    "Key AB_a#bCDEFGHIJKLMNOPQRS== is unknown, key a#bCDEFGHIJKLMNOPQRS=on",
  ],
  ["Key ABCD1+/efGHIJKLMNOPQ== is unknown", "Key # is unknown"],
  ["Key AB+/cdEFGHIJKLMNOPQ1== is unknown", "Key # is unknown"],
  ['Value oneVeryLongParameter2="on" is unknown', 'Value oneVeryLongParameter#="on" is unknown'],
  ["Invalid xpath: /Order1/Header/OrderType='ZOR'", "Invalid xpath: /Order#/Header/OrderType='ZOR'"],
  ["Invalid xpath: Order1/Header/OrderType='ZOR'", "Invalid xpath: Order#/Header/OrderType='ZOR'"],
  [String.raw`{\"traceId\" : \"ab-cd-e1\"}`, String.raw`{\"traceId\" : \"#\"}`],
  [String.raw`{'\"traceId\"' : '\"ab-cd-e1\"'}`, "{'\\\"traceId\\\"' : '\\\"ab-cd-e#\\\"'}"],
  ["Session ID: abcdefghijklmnop", "Session ID: #"],
  ["Session ID: abcdefghijklmn1", "Session ID: #"],
  [
    "Record ab_cd1ef2gh3ijk is locked, record abXcd1ef2gh3ijk is locked",
    "Record ab_cd#ef#gh#ijk is locked, record # is locked",
  ],
  [
    "Refused by mx_a-am0pr02.eurprd02.prod.outlook.com, by mx1.a.b.prod.outlook.com",
    "Refused by mx_a-am#pr#.eurprd#.prod.outlook.com, by mx#.a.b.prod.outlook.com",
  ],
  ["Request ID: abcd1234===, request ID: 0HMVD9D2K3K4L:000000012", "Request ID: #=, request ID: #:#"],
  ["Step x1.5:0A000000, step 1.5:0A000000x, step 1.5:ABCDEF1", "Step x#:#, step #:#A#x, step #:ABCDEF#"],
  ["Session ID: A4711, session ID: AB4711", "Session ID: A#, session ID: #"],
  ["Request 5f3a9c1 failed", "Request #f#a#c# failed"],
  ["Request x15f3a9c12 failed, request 5f3a9c123x failed", "Request x#f#a#c# failed, request #f#a#c#x failed"],
  ["Step 12.55f3a9c12 failed", "Step #.# failed"],
  ["Stream@beef, stream@deadbeef, stream@6d06 closed", "Stream@#, stream@# closed"],
  // Dates, times and amounts
  ["Order PO-2026-12-24 is locked, order x2026-12-24 is locked", "Order PO-#-#-# is locked, order x#-#-# is locked"],
  ["Order 2026-12-24-001 is locked, order 2026-12-24x is locked", "Order #-#-#-# is locked, order #-#-#x is locked"],
  ["Version 1.2026-12-24, ratio 1.10:11", "Version #-#-#, ratio #"],
  ["Certificate expired on 25-Dec-2026", "Certificate expired on #"],
  ["Certificate expired on Dec 24, 2026, or on 24 December 2026", "Certificate expired on #, or on #"],
  ["Invoice 471 May be a copy, in December 500 orders failed", "Invoice # May be a copy, in December # orders failed"],
  ["Job InvoicesDec 24 failed, ToDo 2026-12-24 is open", "Job InvoicesDec # failed, ToDo # is open"],
  ["12 Marketing campaigns failed, 12 Araç is unknown", "# Marketing campaigns failed, # Araç is unknown"],
  [
    "Period ÄMay 2027, period January 20271, on 4 may 20271 orders failed",
    "Period ÄMay #, period January #, on # may # orders failed",
  ],
  ["Since Fri 1.1.2027, since Fri 1.11.27, since Fri 2027.1.1", "Since #, since #, since #"],
  ["Since Fri .1.27, since Fri 1..27, since Fri 1.1.", "Since Fri .#, since Fri #..#, since Fri #."],
  ["Since 24-DEC-261, release V4/May/2027 failed", "Since #-#, release V#/May/# failed"],
  ["Since Fri 12027.1.1, since Fri 1.111.2027, since Fri 1.1.20277", "Since Fri #, since Fri #, since Fri #"],
  [
    "Ratio 10:111, step 10:11abc: x, step 10:11a: x, step 10:11a1: x",
    "Ratio #, step #abc: x, step #:#a: x, step #:#a#: x",
  ],
  ["Pressure 10.5mbar, no answer within 1h2m3s4ms", "Pressure #.#mbar, no answer within #h#m#s#ms"],
  ["On 24 December 500 orders failed, on 24 December 26", "On # orders failed, on #"],
  ["Lock timed out at 09:15:30,250", "Lock timed out at #"],
  ["At 12:00 amounts are locked, HTTP 503:15 retries", "At # amounts are locked, HTTP 503:# retries"],
  ["Since 12:00 ESTABLISHED links are closed", "Since # ESTABLISHED links are closed"],
  ["Job Script5m failed, next one in 12min", "Job Script#m failed, next one in #min"],
  ["Limit 500THB exceeded", "Limit #THB exceeded"],
  ["Offset (30,-5) is invalid, amounts 12.50-, 7", "Offset (#) is invalid, amounts #"],
  ["No answer within P12DT10H, no answer within PT3.55S", "No answer within #, no answer within #"],
  ["Amount 12345678.50", "Amount #"],
  // Addresses
  ["Step.a:b:c:1 failed, step a:b:c:1x failed", "Step.a:b:c:# failed, step a:b:c:#x failed"],
  ["Step x:a:b:c:1 failed, step a:b:c:1::x failed", "Step x:a:b:c:# failed, step a:b:c:#::x failed"],
  ["Step a:1:b:2:c:3:d:4:e:5 failed", "Step a:#:b:#:c:#:d:#:e:# failed"],
  ["Step a:b:c:1234 failed, step a:b:c:12345 failed", "Step # failed, step a:b:c:# failed"],
  ["Step 12345:b:c:1 failed, step 1:2:3:4:5:6:7:8:9:a failed", "Step #:b:c:# failed, step #:a failed"],
  ["2001:db8::1: refused, 10.0.0.1: refused, 2001:db8:: refused", "#: refused, #: refused, # refused"],
  ["Call <a>https://erp.acme.example/orders?id=1</a>", "Call <a>https://erp.acme.example/orders?…</a>"],
  // Several of a kind
  ["Orders PO-1,PO-2 are locked", "Orders PO-# are locked"],
  ["Locked are PO-1, PO-2.", "Locked are PO-#."],
  ["<orders>4711,4712</orders>", "<orders>#</orders>"],
  ["Flags no,no,1, no,no,2 and no;no;1, no;no;2", "Flags no,no,#, no,no,# and no;no;#, no;no;#"],
  [`Orders ${x(80)}1, ${x(80)}2 are locked`, `Orders ${x(80)}# are locked`],
  [`Orders ${x(81)}1, ${x(81)}2 are locked`, `Orders ${x(81)}#, ${x(81)}# are locked`],
  [`Orders 1${x(80)}, 2${x(80)} are locked`, `Orders #${x(80)} are locked`],
  [`Orders 1${x(81)}, 2${x(81)} are locked`, `Orders #${x(81)}, #${x(81)} are locked`],
];
