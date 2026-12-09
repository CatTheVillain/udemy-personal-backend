import { inflateSync } from 'node:zlib';

// The mounted suite's original MPEG-4 clip remuxed with FFmpeg -map 0:v:0 -c copy -movflags +faststart.
export const ORDINARY_VIDEO = inflateSync(
  Buffer.from(
    'eJyNUk1LAzEQfdn6hShULFKhyIo9+tVavCk9ehA8KfhxSZusLm7cZRMXFJQcPNSDP8SbIPoLvHj1Jv4YNdnKbq2Kwz6yybyZzLwJgIqnziJfhgJwYFZfhnURNWpAYUmEYQIgEMkRQ481UxD7ZUZ6Wd/3TfxpDuDsqZgeAzhQx/bOQn+2H7L8595iF0CVMyUBVHggVRbRzMWSF8F8CsAV7Ofet5/sZuGIBfGXJ/EZzzN3fMbDDXrCAm445EL4Jx6AUiJs0nyZVZb6KizmXq6NsdM4cNN/siZVKwDwKpVkOc6ziBrJL1KYpovYACwsY3STJm1XRPyw0S+lsfL7O4AtLpmRCQWt9ToIBrTWy+5EyukYDGqtZwByZ6p7uJ5Mrycunm46GMeVU2oPaa2JY8qIqIy6BRqUWir+Ur/TRVkqOxlkPDuVilSy3Xue5ZFKnnd9E9lZO8z4hX0A9JQpM9Fdwe1qbDY/PcH8mEZRkFdi3k+fSPVWhaGdDrXBVuVNmnirK4u1xdpy/bOBES/mZvzTglEFkHsUhwHyODVYnnu7/ABrTG35',
    'base64',
  ),
);

// FFmpeg 9.0.2. Both fixtures use -movflags +empty_moov+default_base_moof+frag_keyframe.
// The input is -f lavfi -i color=c=black:s=16x16:r=1:d=1, encoded as -c:v libx264 -preset ultrafast.
export const FRAGMENTED_VIDEO = inflateSync(
  Buffer.from(
    'eJyVVM2KJEUQjupxBQfBPoywhz2EP8iC0zVZNT3N2JCg2yzOYcUFcUEQiuzMrKm0KyurM7N7pteLoAfPHnwAbz6BJ2EPHjx5dsWDgvhzWfEJWjJnmqlpcMGgsqIyMuKLqC+iCgBulX7VKmeOAHoQtHJmpNthBtD7TRuzBIBaLysB12Tnz6iSeF1Jct1re/8mPFV6AMkf3rIZAHzoZzHnzlPQ/1/e/uWC5FMtFAMA1GL7vS4qfP+7qAaVqO3mZKmE7Ho+UEKaE9aIWgafJNWqKQFgb6kjaLeEV8XF2S1hZdkp8fmFrfHy+Ynz0xoAvnLeiY7PF2zJs/8koA99OAGIK3rs3WNLPjpMszQjOdZqep6Pht2Im+s1AOyzJZ8kdx7trn+FF0/vPNr96eOkH9iON/zn5Y8SeKb64YXvQ46WufYye1h9573r1uC84539nvPu4XadznPT2d/WS3keWuBt1NDB7wpbCB9a9YGWUQd5qdsWLZRlbVt3g/ZV7Xyg/WtvTKSdxeAIfo8tyw0/AFBpY0JL+rqsurTf95bFlvlg78HxhT3MR08mF2Xu+VL4rYpvertoAODGJU7bi+ae1oJ5gN57z95Yr9/9+e5f3/7++OSbL/d/xMevPPk7NAkHyI2VmI2O0B7m+SGS4THhU4IDPEnz0fDgnft33x4M8a0HE+RGSI4DnJh2VcvSY07I4SAn+REOsPK+HR8cnJ2dpWFqTc2a1NjTg5AlrbyucYCm9co0boycTRmnBK0saYZCTmvDZ5SMyZgga1i9cjLsUEsqFEO3mGpJCbZuRbNwL6ygWUrImKSEoFbnUhQBK0QUljWnkmYj5JU1mhVa0iy0vK6VowSPz48F95Qgn2tKUEgmHppG0jzbzzIsmfNF62aqpdkGYN4WpiydDEG+spIJRzOsjZmxSjJRXNlcrbi8MhBsbEzBlWY+lKEaL23NuBSU4LReWLYquNEtiwWZxnnLVCNFoRpvWfApLdMyQJ1JdVr5lhKcyZVqPM2PNo+FVk3IzmUj+SJAxfBAiZWuCkRzym2JeuqtDExyW9L8MCU4D9kpSUcE522AiZqd09EbOG+dly0domoLy7wyNEuHBNmcEvgEAHbl55+NX7sNz/V+AYCJLm0Y+Nd9aVly/d+xNa87kMRp7uvSbj7Qyb/HE0KH',
    'base64',
  ),
);

// Same video input with -vf trim=start=2, plus -f lavfi -i anullsrc=r=8000:cl=mono:d=0.25.
// FFmpeg maps both streams and encodes the audio as AAC. ffprobe reads three audio packets and zero video packets.
export const EMPTY_VIDEO_WITH_AUDIO = inflateSync(
  Buffer.from(
    'eJytU01rE0EYfmazrVBEF0ywh4JR68lYmhqDx9BccuhNLIheJplds3Ynu8xMlvqBDOjBsz/Bm7/BgwU9iAfxLIJ4EG+CvyAykw2dfDQoOOy7786+H/O+z/MOgI1IPcximd4APBgdy7TJs0Yd8N/xNM0BJDzvM0ytCy2riH2OF5n2mt23sHR5APmpBD0AcE8d2DNLS7L/27lBISDPOIspgCpns32NK7z93qprfZaIiSWPWeh67scsTDt0wJLQ+JAtHg8iAOWc26RuCZtsbNtgIoycEk8PRVItvn9J1U0AvJJKMsfnJc179RMBCBCgA1ixHuU9mvea17fqW/XtnWoSdw93mg03Yn00AlCjea9Ndo/WRt9Rub97tPblMQkM2vZV/X3pAYHf/3T2gzkjozIrTjcSSKWkW4NUsufsy1LJR7N1StVLHX7eLqHZm+sSIGRR/0vHi9w9mebx+C6iWabDget5Kx0OmEPzakFzIPlU0r+h+GNB8dMZigc8a9C5lsh4Woub1gwls6CXtNZX4MHXWp9vVazxjTayorVeqbzY/4FVrTUxMJa7Sig4Pv+HPnR4Hh4aaJWwGs54uMu1ewvsdMiU6fwOD9UEgYsuHZzFgmZZ4gbV4kSapjZfqzS1kFMbbJPv0TyajD+AJzxNLV086ruQMyWopUuZ/x5ujgv0jf1cMYBlFTE1U3FNCTMfJVLM7PNJTKF9oPR5rHGZM6q+wr2Q8LZbZ8h69ZQRAG0eCVP6VRUJSo5xwjxW/jdiL0HAIzGhov0HoK+4jQ==',
    'base64',
  ),
);
