#!/usr/bin/env python3

"""Seed the shared local Vertica target with the demo dataset."""

from seed_dummy_data import main


if __name__ == "__main__":
    main(default_target="vertica")
