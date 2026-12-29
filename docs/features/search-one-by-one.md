# Search results one by one (spec, approved 2026-12-29)

**Goal:** Slow net pe pehla gaana aate hi dikhe aur chal sake; baaki list ka wait na karna pade.

1. **YouTube (Android):** search ka jawab poora download hone se pehle hi padha jaata hai (`readAsItArrives` + `createObjectReader`); har poora gaana milte hi `MusicSource.search` ke `onPartial` se list mein aata hai, usi order mein.
2. **Order screen pe:** phone ke apne gaane, phir YouTube, phir Archive/FMA. Archive/FMA tab tak ruke rehte hain jab tak YouTube ka jawab ya error na aa jaye, taaki dikhi hui row apni jagah se na hile. DJ/autoplay ko milne wala order nahi badla.
3. **UI:** 1 gaane se hi list dikhti hai aur tap hota hai; neeche "Finding more songs…" jab tak aur aa rahe hain.
4. **Net beech mein toota:** jo gaane dikh gaye wo rehte hain, par adhoori list save nahi hoti; purani saved poori list bani rehti hai.
5. **Fallback:** jaldi padhna fail ho to pehle jaisa: poora jawab aane pe list.
6. **Cancel:** naya search likhne pe purane YouTube search ka download sach mein rukta hai.
7. **Tests:** piece-wise JSON reader, YouTube streaming, registry ka order/hold/save. Network mock.
8. **Limits:** Windows app mein sirf order badla hai, ek ek karke nahi aata. Tez net pe sab lagbhag saath hi aata hai.
9. **Out of scope:** halki thumbnails, Windows pe streaming.
