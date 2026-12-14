# Redmi ja Samsungi võrdlustest (rakendus 0.6.1)

Kasuta mõlemas telefonis sama prooviversiooni aadressi ja sama JPEG-faili.

1. Ava rakendus mõlemas telefonis samas brauseris (näiteks Chrome). Kontrolli rakenduse versiooni **0.6.1** ja pane brauseri versioon kirja. Vali **Proovi ilma kontota (demo)**. Demo saab aktiivse mudeli laadida, kui andmebaasis on rakendatud `005_demo_model_read.sql`. Kui mudeli laadimine demos ebaõnnestub, kontrolli ühendust või kasuta testkontot. Sisselogitud režiimis salvestatakse foto ja esialgne loendus juba enne kinnitamist.
2. Jäta **Ühilduvusrežiim (ilma GPU-kiirenduseta)** välja ja laadi mudel. Kontrolli, et mõlemas seadmes kuvatakse sama varraste mudeli tähis ja fail, näiteks `yolo11n_v37` ja `yolo11n_v37.onnx`. Tähis `coco_test` osutab üldisele testmudelile. Vali mõlemas **täpselt sama olemasolev JPEG-fail** galeriist.
3. Ava **Diagnostika** ja kopeeri tekst mõlemast telefonist. Märgi juurde seadme nimi ja brauseri versioon. Võrdle väljundi kuju, suurimat skoori, kandidaatide arvu, mudeli läve ja vaikeseadetega loendust. Loendus diagnostikas ei muutu ringide käsitsi parandamisel ega pelgalt liugureid liigutades; kontrasti uus arvutus uuendab diagnostikat.
4. Vajuta **Tühista ja pildista uuesti**, lülita ühilduvusrežiim sisse ning vajuta **Laadi mudel**. Lehte ei ole vaja värskendada. Fotovalik peab jääma uue laadimise lõpuni keelatuks. Vali sama JPEG uuesti ja kopeeri teine diagnostika. Sel korral peab arvutusrada olema **WASM / CPU**.
5. Alles seejärel proovi kummagi telefoni kaameraga tehtud fotot. Eraldi kontrolli fotot, millel vardaid ei ole: korrektne null on lubatud tulemus ning kasutajale ei tohi väita, et iga null on tehniline viga.

Kui automaatrežiim annab Redmis sama mudeli, läve ja JPEG-failiga ootamatu nulli ning ühilduvusrežiim leiab vardaid, võrdle diagnostika rida **Arvutusrada**. „WebGPU, WASM-varuga” tähendab, et WebGPU seade käivitus. Sel juhul tasub uurida GPU kaudu tehtavat arvutust. Kui mõlemas katses on kirjas „WASM / CPU”, kontrolli ka rakenduse ja mudeli versiooni ning diagnostikas kuvatavat läve. Ebaõnnestunud tuvastuse diagnostikas kuvatakse vea põhjus.

**Veatee ja lukustuse kontroll.** Kohalikus automatiseeritud testis võib ONNX-i väljundi asendada NaN-i või vale kujuga tensoriga: rakendus peab näitama arusaadavat veateadet, eemaldama vana tulemuse ja jätma `saveCount`-i kutsumata. Inference'i erindit ei tohi esitada eduka nullina. Vigane pildifail peab andma avamisvea. Mudeli laadimise ja tuvastamise ajal ei tohi teine klõps alustada paralleelset laadimist/fotot ega lubada režiimi vahetamist. Kontrasti uus arvutus kasutab sama lukku. Pärast viga saab uuesti proovida või režiimi vahetada; pärast õnnestunud nulli tuleb esmalt ülevaatus tühistada.

**Salvestus.** Tavarežiimis salvestatakse korrektne null senise töövoo järgi. Tühistamine ei kustuta juba käivitatud taustasalvestust. Katkise inference'i korral uut fotot/loendust ei salvestata; vealogi võib siiski saada veateate. Diagnostika kopeerimine ei sisalda fotobaite, foto failinime, kimbu koodi ega kasutaja kontoandmeid.

**Arenduskontroll:** `app`-kaustas `npm test` ja `npm run build`. Päris Redmi ja Samsungi tulemused tuleb prooviversiooniga eraldi dokumenteerida.
