# Changelog

What changed for people who use Momentsnip. Versions 0.1.2 to 0.1.47 were test
builds and were never published.

## 0.1.48

Compared with 0.1.1.

**New**

- The bar shows pictures of the video along its timeline. It stands on the video
  with nothing behind it, and the rest comes when you ask for it.
- The start and end times are the handles: drag a time to move that end, or
  click it to type one.
- A clip starts on the picture you chose. When the video has no complete picture
  there, Momentsnip encodes the first part again. It says so when a clip can start
  a little early or late.
- Clips from DASH and WebM videos, from files the page made itself, and from
  videos whose sound is in a separate file.
- Several clips can be saved one after another, with a list under the toolbar
  button.
- Settings open from the bar too. They choose the bar's width, where the Clip
  button sits, sites to leave alone and a quiet mode, beside a picture of the bar
  as you set it.
- If you like company, turn on the mascot in the settings. It is off until you do.
- Settings has a row about **Momentsnip Desktop**, a separate Windows app. Its link
  opens a page that says if the app is out yet.

**Changed**

- Recording the player is gone. Momentsnip copies the video, or says why it
  can't.
- New installs suggest Alt+Shift+S, because Chrome now uses Alt+Shift+C itself. A
  shortcut you already have stays as it is.
- Live videos: some streams that were refused can be saved, and a stream that
  stands still starts on time.

**Fixed**

- The file is compared with the picture in the player before it is saved. On
  sites that keep several videos open, or swap one for the next, Momentsnip asks,
  or says it can't, so it doesn't save another video.
- Streams locked with a key (AES-128) count as protected and are refused too.
- If the browser doesn't take the download, Momentsnip says that nothing was
  saved. In a player that the page around it shut in, it offers to open the
  player in its own tab.
- For a video file on your computer, Momentsnip says plainly that it can't clip
  one.
- A page on the internet can't point Momentsnip at devices on your own network.

## 0.1.1

- Prepared for the Chrome Web Store's review.

## 0.1.0

- First public source: choose a part of a web video and save it as a file.
