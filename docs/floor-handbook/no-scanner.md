# No scanner

**What happens.** Every code field takes a scanner (keyboard wedge), the **camera**, or typing. The
field knows which one it was.

**What you do.**

1. Try the camera first: press the camera button on the field (needs HTTPS and a browser that can
   read barcodes; if it cannot, the field says why).
2. Otherwise type the code exactly as printed on the label.
3. At a hand-off (Verify reads PICKED, Mix reads VERIFIED, Blend reads MIXED, QC 1 reads READY FOR
   QC, the QC 1 rack location), a typed code asks **why the label could not be scanned**: at least
   eight characters, such as "scanner battery dead" or "label smudged".
4. A code that is not this container's label is refused, typed or scanned.

**What is recorded.** The code read, at which stage, whether it was scanned or typed, the reason for
a typed one, who and when. A typed code is exactly how an unlabelled container could move on
silently, so it always carries a reason.
