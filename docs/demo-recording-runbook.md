# Record Cordillera in four minutes

Open [Pipelines](http://127.0.0.1:4310/#pipelines) on the local recording server. Use a 16:9 browser window, ideally 1440 × 810 or larger. Click **Reset demo** in the recording instance before each take. Check that the published value reads **192.0 kt** and the verification panel says **Awaiting extraction**. Keep the browser at the top of the page.

Read the quoted paragraphs. The bold lines are cues. Let each result sit on screen for a moment.

## 0:00 to 0:20 · Open on the source table

**Point to the two copper columns in the first row.**

> Hey, I’m Gautam. One of these numbers is 178 and the other is 200. They’re both correct, but choosing the wrong one would understate this mine’s copper production by 11%. I built three small prototypes for Kadoa around this one mine, using synthetic filings.

## 0:20 to 1:35 · Pipelines

**Click Run baseline, then Test repair. Pause on the red column.**

> The original parser expected four columns. The company added a fifth, so the extraction failed. That’s the easy failure to catch. Here’s the one I was more interested in.
>
> This repair gets the parser running again. All four standard checks pass. We have a number, it’s in range, and the row looks complete. But the parser is reading payable copper. The analyst asked for contained copper.
>
> So I added two checks. Which column did the value come from? And when I run the same parser over last quarter’s figures, do I still get the 192 we already verified? Here it reads 171 instead.

**Click Try publishing repair. Point to the unchanged published figure. Then click Test correction and Publish correction.**

> Even if I try to publish it, the server blocks it. The last good value stays available. Now I’ll run the corrected parser. The highlight moves one column to the right, the checks pass, and we can publish 200 thousand tonnes to the simulated destination.

## 1:35 to 2:40 · Monitors

**Click Monitors, then Run baseline. Wait for Skipped on the left.**

> There’s an earlier problem too. What if a filing never makes it to the parser? Here, two companies report on the same mine almost simultaneously. The worker is still reading Andes when Pacific files. In this first setup, the second report gets skipped.

**Click Run with queue. Point to Saved to disk. Click Restart worker.**

> On the right, I’ve saved the original documents and queued the work in SQLite. Pacific is waiting on disk. I’m going to restart the actual worker while that filing is waiting.
>
> You can see the process ID change. The new worker picks up Pacific and extracts 74 thousand tonnes. Now we have both reports.

**Click Replay filing. Keep the two results in view.**

> And if the same filing comes in again, its revision and content hash identify it as a repeat. The replay count goes up, but we still have just two results.

## 2:40 to 3:45 · Datasets

**Click Datasets. Point to the ownership split, then click Save Oct 18 snapshot.**

> Now we have both numbers. Can we add them? Andes reports production for the entire mine, even though it owns 60%. Pacific only reports its 40% share. So adding them would count Pacific’s share twice.
>
> There’s another issue. Pacific’s 74 implies 185 for the whole mine. Andes says 200. That’s outside the tolerance, so I’ve withheld the total. Let’s save what an analyst knew on October 18.

**Click Apply amendment. Show 200 kt and 40%. Switch to Oct 18, then Oct 19.**

> Pacific corrects its share to 80. Now both reports imply 200. Adding them would give us 280, a 40% overstatement.
>
> The correction was dated October 18, but our system only had it on the 19th. If I go back a day, the conflict is still there. That keeps tomorrow’s information out of yesterday’s backtest.

## 3:45 to 4:00 · Finish on the reconciled result

> What I wanted to show is how an analyst could check where that 200 came from, whether we captured both filings, and when the number was actually available. Thanks for watching.

## Restart the local server if needed

From the existing project folder, run the following commands with Node.js 22.15 or later. Leave the terminal open while recording. Stop the server with Control-C.

```sh
DB_PATH="$(mktemp -d)/recording.db" PORT=4310 npm start
```
