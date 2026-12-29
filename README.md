# Trip map

See a road trip drawn on a map. Give it a spreadsheet of places in the order you visited them, and it adds a labelled pin for each one, finds the driving route between them, and animates the whole trip from first stop to last.

![A trip through the Southwest parks](screenshot.png)

## Run it

1. Click **Code → Download ZIP** on GitHub and unzip it, or clone the repository.
2. Open `index.html` in your browser.

There is nothing to install. You need an internet connection for the background map and for finding routes.

## Load your own trip

Click **Upload CSV or Excel file**. Each row is one stop, in the order visited: a name, then latitude and longitude.

| Name | Coordinates |
| --- | --- |
| Las Vegas | 36.1699, -115.1398 |
| Zion Canyon | 37.2002, -112.9869 |

- Latitude and longitude can share one cell, as above, or sit in two cells next to each other.
- A heading row is optional. Rows without coordinates are skipped, and the page tells you which.
- In an Excel file, every sheet with at least two stops becomes its own trip.
- `.csv`, `.tsv`, `.xlsx`, `.xls` and `.ods` files work. You can also paste rows straight from a spreadsheet.

Try it with [`example.csv`](example.csv).

A new trip takes a second or more per leg to look up, so a few hundred stops take several minutes the first time. Your browser remembers the trip and its routes.

## What you can change

- Shortest distance or fastest time
- Pins, pin labels and state boundaries on or off
- Colours for the route, pins, land, water and state lines
- A full-screen map with everything else hidden (**Esc** brings it back, **Space** plays and pauses)

## Good to know

- **Shortest is not fastest.** The shortest route often uses back roads.
- **Legs over about 930 miles** use the fastest route, because the shortest-route service does not accept them.
- **Places with no road between them** are joined by a dashed straight line.
- **Privacy:** your file stays in your browser. The coordinates of your stops, but not their names, are sent to the routing services below.
- The routing services are free, shared and run by volunteers. The page sends them at most one request per second; please keep it that way.

## Trips that load automatically

To have your own trips in the menu every time, create `my-trips/trips.js` in the same format as [`example.js`](example.js). Git ignores that folder, so your places are not uploaded with the code.

## Credits

- Routes: [Valhalla](https://valhalla.openstreetmap.de) hosted by FOSSGIS, and [OSRM](https://project-osrm.org)
- Background map: [OpenFreeMap](https://openfreemap.org), © OpenMapTiles, data from [OpenStreetMap](https://www.openstreetmap.org/copyright)
- [MapLibre GL JS](https://maplibre.org) and [SheetJS](https://sheetjs.com), included in `vendor/` with their licences

## Licence

[MIT](LICENSE). The libraries in `vendor/` keep their own licences.
