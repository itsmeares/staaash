---
title: Search
description: Find files by name or by the words inside them, and what search can and can't read.
---

Press <kbd>/</kbd> and type. Staaash looks at file names and at the words inside your files. Capitals and accents don't matter, so `cafe` finds `Café`.

![Search results for the word paint](./images/search-light.png)
![Search results for the word paint](./images/search-dark.png)

## Words inside files

Every word you type has to be in the file, and the start of a word is enough. `inv 2024` finds a PDF that says "Invoice no. 2024-17".

Put words in quotes to find them in that exact order, like `"due friday"`.

Staaash reads text files, PDFs, Word, Excel, PowerPoint and OpenDocument files, EPUB books and saved web pages. A new file can usually be found within a minute, or later if the server is still busy with others.

## Scanned papers

A scan is a picture of text, so it takes longer to read. The owner decides [if scans are read at all](/docs/configuration/#reading-scans). The Windows server without Docker can't read them.

## Why can't I find a file?

- It's in [Locked](/docs/using-the-drive/#locked). Nothing in there shows up in search.
- It's bigger than 100 MB. Those are only found by name, unless they're plain text.
- The word is far into a very long file. Staaash reads the first 1 MB of text, about 300 pages. Words in quotes are only found in the first 16,000 words or so.
- You searched for a single letter. Those only count inside quotes.
