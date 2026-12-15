import { HARPIA_WORDMARK } from "@harpia/brand";
import type { SVGProps } from "react";

export function isHarpiaProjectName(name: string | null | undefined): boolean {
  return name?.trim().toLowerCase() === "harpia";
}

// Pure-vector geometric HARPIA wordmark (font-free, from @harpia/brand).
export function HarpiaWordmarkLetters(props: SVGProps<SVGSVGElement>) {
  return (
    <svg
      viewBox={`0 0 ${HARPIA_WORDMARK.width} ${HARPIA_WORDMARK.height}`}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      {...props}
    >
      <g fill="currentColor">
        {HARPIA_WORDMARK.glyphs.map((item) => (
          <g key={`${item.char}-${item.x}`} transform={`translate(${item.x}, 0)`}>
            {item.glyph.paths.map((d) => (
              <path key={d} d={d} />
            ))}
          </g>
        ))}
      </g>
    </svg>
  );
}

// Harpia Studio official geometric crest mark. Keeps the upstream export name for clean merges.
export function HarpiaWordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="145 90 710 815" fill="none" xmlns="http://www.w3.org/2000/svg">
      <g opacity="0.6" fill="currentColor">
        <polygon points="304,474 347,485 367,535 394,549 429,542 440,567 378,579 397,563 354,543 336,504 302,480" />
        <polygon points="698,480 664,504 646,543 603,563 622,579 560,567 571,542 606,549 633,535 653,485 696,474" />
        <polygon points="367,588 392,614 424,629 347,658 325,670 351,609 312,614 302,601" />
        <polygon points="698,601 688,614 649,609 675,670 653,658 576,629 608,614 633,588" />
        <polygon points="500,768 418,679 422,650 360,670 408,814 414,711 500,814 586,711 592,814 640,670 578,650 582,679" />
      </g>
      <g fill="currentColor">
        <polygon points="343,133 435,363 421,356 346,255 335,240 324,195" />
        <polygon points="676,195 665,240 654,255 579,356 565,363 657,133" />
        <polygon points="234,104 388,355 372,370 259,261 224,196" />
        <polygon points="776,196 741,261 628,370 612,355 766,104" />
        <polygon points="175,202 360,381 344,396 306,377 242,336 191,284" />
        <polygon points="809,284 758,336 694,377 656,396 640,381 825,202" />
        <polygon points="162,303 300,391 308,410 246,397 236,395 194,368" />
        <polygon points="806,368 764,395 754,397 692,410 700,391 838,303" />
        <polygon points="191,394 321,446 266,448 223,438" />
        <polygon points="777,438 734,448 679,446 809,394" />
        <polygon points="393,595 442,609 469,644 434,623 400,603" />
        <polygon points="600,603 566,623 531,644 558,609 607,595" />
        <polygon points="269,468 287,473 262,528 278,555 218,582" />
        <polygon points="782,582 722,555 738,528 713,473 731,468" />
        <polygon points="302,480 336,504 354,543 397,563 367,588 302,601 312,576 282,528" />
        <polygon points="718,528 688,576 698,601 633,588 603,563 646,543 664,504 698,480" />
        <polygon points="286,566 294,579 276,618 312,614 307,708 325,670 347,658 314,790 271,703 289,648 232,695 252,588" />
        <polygon points="748,588 768,695 711,648 729,703 686,790 653,658 675,670 693,708 688,614 724,618 706,579 714,566" />
        <polygon points="360,670 408,814 406,837 341,753" />
        <polygon points="659,753 594,837 592,814 640,670" />
        <polygon points="500,306 435,319 460,396 404,368 352,418 324,403 346,449 454,513 500,482 546,513 654,449 676,403 648,418 596,368 540,396 565,319" />
        <path d="M 375.72,486.43 A 30.5,30.5 0 1 0 427.95,517.77 L 416.78,511.07 A 17.5,17.5 0 1 1 386.9,493.14 Z" />
        <path d="M 624.28,486.43 A 30.5,30.5 0 1 1 572.05,517.77 L 583.22,511.07 A 17.5,17.5 0 1 0 613.1,493.14 Z" />
        <path
          d="M 500,501 L 463,526 L 448,576 L 395,587 L 447,601 L 476,632 L 500,704 L 524,632 L 553,601 L 605,587 L 552,576 L 537,526 Z M 473,543 C 466,544 462,554 460,570 L 477,558 C 478,548 477,543 473,543 Z M 527,543 C 534,544 538,554 540,570 L 523,558 C 522,548 523,543 527,543 Z"
          fillRule="evenodd"
        />
        <polygon points="500,814 414,711 412,750 427,803 500,886 573,803 588,750 586,711" />
      </g>
      {/* oxlint-disable-next-line shadcn/no-raw-colors -- official Harpia brand accent color */}
      <g fill="#D9531E">
        <polygon points="346,255 421,356 400,348" />
        <polygon points="600,348 579,356 654,255" />
        <polygon points="246,397 308,410 314,427" />
        <polygon points="686,427 692,410 754,397" />
        <polygon points="266,448 321,446 327,464" />
        <polygon points="673,464 679,446 734,448" />
        <polygon points="351,609 325,670 307,708 312,614" />
        <polygon points="688,614 693,708 675,670 649,609" />
      </g>
    </svg>
  );
}
